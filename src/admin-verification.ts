import { Router } from "express";
import type { MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import { getOperatorProfilesCollection, getOperatorSpecialistId, getSpecialistsCollection } from "./db.js";
import { requireRole } from "./require-role.js";

export default function createAdminVerificationRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const profiles = getOperatorProfilesCollection(mongoClient);
  const specialists = getSpecialistsCollection(mongoClient);

  router.use(requireRole(auth, "admin"));

  router.get("/operators", async (_request, response) => {
    const pending = await profiles.find({ verificationStatus: "Pending" })
      .sort({ updatedAt: 1, _id: 1 })
      .limit(50)
      .toArray();

    response.json({
      profiles: pending.map((profile) => ({
        id: profile._id,
        revision: profile.revision ?? 0,
        name: profile.name,
        department: profile.department,
        city: profile.city,
        clinic: profile.clinic,
        licenseNumber: profile.licenseNumber,
        fee: profile.fee,
        modes: profile.modes,
      })),
    });
  });

  router.patch("/operators/:id", async (request, response) => {
    const { status, revision } = (request.body ?? {}) as Record<string, unknown>;
    if (status !== "Approved" && status !== "Rejected") {
      response.status(400).json({ message: "Choose Approve or Reject." });
      return;
    }
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      response.status(400).json({ message: "Reload the review queue and try again." });
      return;
    }

    const operatorId = request.params.id;
    const changed = await mongoClient.withSession((session) =>
      session.withTransaction(async () => {
        const application = await profiles.findOneAndUpdate(
          {
            _id: operatorId,
            verificationStatus: "Pending",
            // Step 11 profiles predate the revision field.
            revision: revision === 0 ? { $exists: false } : revision,
          },
          { $set: { verificationStatus: status, reviewedAt: new Date() } },
          { session, returnDocument: "after" },
        );

        if (!application) return false;

        if (status === "Approved") {
          const { name, department, city, fee, modes } = application;
          const id = getOperatorSpecialistId(operatorId);

          await specialists.updateOne(
            { id },
            { $set: { name, department, city, fee, modes, verified: true } },
            { session, upsert: true },
          );
        }

        return true;
      }),
    );

    if (!changed) {
      response.status(409).json({ message: "This profile changed or was already reviewed. Reload the queue to see the latest version." });
      return;
    }

    response.json({ status });
  });

  return router;
}
