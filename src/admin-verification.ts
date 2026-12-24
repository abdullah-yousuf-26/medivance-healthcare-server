import { Router, type ErrorRequestHandler } from "express";
import type { MongoClient } from "mongodb";
import { accountIds, getAccountsCollection } from "./account-access.js";
import type { createAuth } from "./auth.js";
import { getOperatorProfilesCollection } from "./db.js";
import { getLicenseDocumentsCollection } from "./license-documents.js";
import { updateOperatorListing } from "./operator-listing.js";
import { requireRole } from "./require-role.js";

export default function createAdminVerificationRouter(
  client: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const profiles = getOperatorProfilesCollection(client);
  const accounts = getAccountsCollection(client);
  const documents = getLicenseDocumentsCollection(client);

  router.use(requireRole(auth, "admin"));

  router.get("/operators", async (_request, response) => {
    const pending = await profiles.find({ verificationStatus: "Pending" })
      .sort({ updatedAt: 1, _id: 1 })
      .limit(50)
      .toArray();
    const metadata = await documents.find(
      { _id: { $in: pending.map((profile) => profile._id) } },
      { projection: { licenseNumber: 1, uploadedAt: 1 } },
    ).toArray();
    const documentsById = new Map(metadata.map((document) => [document._id, document]));

    response.json({
      profiles: pending.map((profile) => {
        const document = documentsById.get(profile._id);
        return {
          id: profile._id,
          revision: profile.revision ?? 0,
          name: profile.name,
          department: profile.department,
          city: profile.city,
          clinic: profile.clinic,
          licenseNumber: profile.licenseNumber,
          fee: profile.fee,
          modes: profile.modes,
          documentUploadedAt: document?.licenseNumber === profile.licenseNumber ? document.uploadedAt : null,
        };
      }),
    });
  });

  router.get("/operators/:id/license", async (request, response) => {
    const profile = await profiles.findOne({ _id: request.params.id }, { projection: { licenseNumber: 1 } });
    const document = profile
      ? await documents.findOne({ _id: profile._id, licenseNumber: profile.licenseNumber })
      : null;
    if (!document) {
      response.status(404).json({ message: "A current license PDF is unavailable." });
      return;
    }

    response.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="MediVance-License.pdf"',
      "X-Content-Type-Options": "nosniff",
    });
    response.send(Buffer.from(document.pdf.value()));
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
    const result = await client.withSession((session) =>
      session.withTransaction(async () => {
        const filter = {
          _id: operatorId,
          verificationStatus: "Pending" as const,
          revision: revision === 0 ? { $exists: false } : revision,
        };
        const application = await profiles.findOne(filter, { session, projection: { licenseNumber: 1 } });
        if (!application) return "changed";

        if (status === "Approved") {
          const document = await documents.findOne(
            { _id: operatorId, licenseNumber: application.licenseNumber },
            { session, projection: { _id: 1 } },
          );
          if (!document) return "missing-document";

          const operator = await accounts.updateOne({
            _id: { $in: accountIds(operatorId) }, role: "operator", suspended: { $ne: true },
          }, { $inc: { listingRevision: 1 } }, { session });
          if (operator.matchedCount !== 1) return "unavailable-account";
        }

        await profiles.updateOne(filter, { $set: { verificationStatus: status, reviewedAt: new Date() } }, { session });
        await updateOperatorListing(client, operatorId, status === "Approved", session);
        return "saved";
      }),
    );

    if (result !== "saved") {
      const message = result === "missing-document" ? "The Operator must upload a PDF for the current license number."
        : result === "unavailable-account" ? "The account must be active and have the Operator role."
        : "This profile changed or was already reviewed. Refresh the queue.";
      response.status(409).json({ message });
      return;
    }
    response.json({ status });
  });

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    return response.status(503).json({ message: "License review is temporarily unavailable." });
  };
  router.use(handleError);
  return router;
}
