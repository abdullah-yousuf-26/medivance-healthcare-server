import { Router } from "express";
import type { MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import {
  getOperatorProfilesCollection,
  getOperatorSpecialistId,
  getSpecialistsCollection,
  type AppointmentSlot,
} from "./db.js";
import { requireRole } from "./require-role.js";

type ConsultationMode = AppointmentSlot["mode"];

function readText(value: unknown, maxLength: number) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length <= maxLength ? text : "";
}

function isConsultationMode(value: unknown): value is ConsultationMode {
  return value === "Online" || value === "In person";
}

export default function createOperatorProfileRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const profiles = getOperatorProfilesCollection(mongoClient);
  const specialists = getSpecialistsCollection(mongoClient);
  router.use(requireRole(auth, "operator"));

  router.get("/profile", async (_request, response) => {
    const userId: string = response.locals.userId;
    const profile = await profiles.findOne({ _id: userId }, { projection: { _id: 0 } });

    response.json({ profile });
  });

  router.put("/profile", async (request, response) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const name = readText(body.name, 100);
    const department = readText(body.department, 60);
    const city = readText(body.city, 80);
    const clinic = readText(body.clinic, 120);
    const licenseNumber = readText(body.licenseNumber, 80);
    const fee = body.fee;
    const modes = body.modes;

    if (!name || !department || !city || !clinic || !licenseNumber) {
      response.status(400).json({ message: "Enter a name, department, city, clinic and license number within the field limits." });
      return;
    }

    if (typeof fee !== "number" || !Number.isSafeInteger(fee) || fee < 0) {
      response.status(400).json({ message: "Enter a consultation fee of zero or more in whole taka." });
      return;
    }

    if (!Array.isArray(modes) || modes.length === 0 || !modes.every(isConsultationMode)) {
      response.status(400).json({ message: "Select Online, In person, or both." });
      return;
    }

    const userId: string = response.locals.userId;
    const profile = await mongoClient.withSession((session) =>
      session.withTransaction(async () => {
        const now = new Date();
        const updated = await profiles.findOneAndUpdate(
          { _id: userId },
          {
            $set: {
              name,
              department,
              city,
              clinic,
              licenseNumber,
              fee,
              modes: [...new Set(modes)],
              verificationStatus: "Pending",
              updatedAt: now,
            },
            $inc: { revision: 1 },
            $unset: { reviewedAt: "" },
            $setOnInsert: { createdAt: now },
          },
          { session, upsert: true, returnDocument: "after", projection: { _id: 0 } },
        );

        await specialists.deleteOne({ id: getOperatorSpecialistId(userId) }, { session });
        return updated;
      }),
    );

    response.json({ profile });
  });

  return router;
}