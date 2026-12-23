import { randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { MongoServerError, type MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import {
  getOperatorProfilesCollection,
  getOperatorSpecialistId,
  getSlotsCollection,
  type AppointmentSlot,
} from "./db.js";
import { requireRole } from "./require-role.js";

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const dhakaOffsetMs = 6 * 60 * minuteMs;
const maxFee = 9_999_999;

type SlotDetails = Pick<AppointmentSlot, "startsAt" | "endsAt" | "mode" | "fee">;
type Change = { kind: "save"; id?: string; details: SlotDetails } | { kind: "remove"; id: string };

const changeErrors = {
  approval: { code: 403, message: "Your specialist profile must be approved to manage slots." },
  missing: { code: 404, message: "Slot not found." },
  locked: { code: 409, message: "Only an available slot that has yet to start can be changed." },
  past: { code: 400, message: "Choose a start time in the future." },
  overlap: { code: 409, message: "This time overlaps another slot on your schedule." },
};

type ChangeResult = { id: string } | keyof typeof changeErrors;

function dhakaDayStart(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;

  const midnight = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== value) return null;

  return new Date(midnight.getTime() - dhakaOffsetMs);
}

function timeOnDay(day: Date, value: unknown) {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return new Date(day.getTime() + (hours * 60 + minutes) * minuteMs);
}

function readSlot(body: Record<string, unknown>): SlotDetails | null {
  const day = dhakaDayStart(body.date);
  if (!day) return null;

  const startsAt = timeOnDay(day, body.startTime);
  const endsAt = timeOnDay(day, body.endTime);
  const { fee, mode } = body;

  if (!startsAt || !endsAt || endsAt <= startsAt) return null;
  if (mode !== "Online" && mode !== "In person") return null;
  if (typeof fee !== "number" || !Number.isSafeInteger(fee) || fee < 0 || fee > maxFee) return null;

  return { startsAt, endsAt, mode, fee };
}

function sendChange(response: Response, result: ChangeResult, successCode = 200) {
  if (typeof result === "string") {
    const { code, message } = changeErrors[result];
    response.status(code).json({ message });
    return;
  }

  response.status(successCode).json(result);
}

export default function createOperatorSlotsRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const profiles = getOperatorProfilesCollection(mongoClient);
  const slots = getSlotsCollection(mongoClient);
  router.use(requireRole(auth, "operator"));

  router.get("/", async (request, response) => {
    const day = dhakaDayStart(request.query.date);
    if (!day) {
      response.status(400).json({ message: "Choose a valid schedule date." });
      return;
    }

    const operatorId: string = response.locals.userId;
    const specialistId = getOperatorSpecialistId(operatorId);
    const [profile, dailySlots] = await Promise.all([
      profiles.findOne({ _id: operatorId }, { projection: { verificationStatus: 1 } }),
      slots.find({
        specialistId,
        status: { $in: ["available", "reserved", "booked"] },
        startsAt: { $gte: day, $lt: new Date(day.getTime() + dayMs) },
      }, {
        projection: { _id: 0, id: 1, startsAt: 1, endsAt: 1, mode: 1, fee: 1, status: 1, clinic: 1 },
      }).sort({ startsAt: 1, id: 1 }).toArray(),
    ]);

    response.json({ canManage: profile?.verificationStatus === "Approved", slots: dailySlots });
  });

  async function applyChange(operatorId: string, change: Change): Promise<ChangeResult> {
    const specialistId = getOperatorSpecialistId(operatorId);
    const id = change.id ?? randomUUID();
    const key = { id, specialistId };
    const editable = { ...key, status: "available" as const };

    try {
      return await mongoClient.withSession((session) =>
        session.withTransaction(async (): Promise<ChangeResult> => {
          // Write to the same profile before checking intervals so simultaneous changes retry.
          const profile = await profiles.findOneAndUpdate(
            { _id: operatorId, verificationStatus: "Approved" },
            { $inc: { scheduleRevision: 1 } },
            { session, projection: { name: 1, clinic: 1 } },
          );
          if (!profile) return "approval";

          const now = new Date();
          if (change.id) {
            const existing = await slots.findOne(key, { session, projection: { status: 1, startsAt: 1 } });
            if (!existing || existing.status === "cancelled") return "missing";
            if (existing.status !== "available" || existing.startsAt <= now) return "locked";
          }

          if (change.kind === "remove") {
            const removed = await slots.deleteOne(editable, { session });
            return removed.deletedCount === 1 ? { id } : "locked";
          }

          const details = change.details;
          if (details.startsAt <= now) return "past";

          const conflict = await slots.findOne({
            specialistId,
            id: { $ne: id },
            status: { $in: ["available", "reserved", "booked"] },
            startsAt: { $lt: details.endsAt },
            endsAt: { $gt: details.startsAt },
          }, { session, projection: { _id: 1 } });
          if (conflict) return "overlap";

          const fields = { ...details, specialistName: profile.name, clinic: profile.clinic };
          if (change.id) {
            const updated = await slots.updateOne(editable, { $set: fields }, { session });
            return updated.matchedCount === 1 ? { id } : "locked";
          }

          await slots.insertOne({ ...key, ...fields, status: "available" }, { session });
          return { id };
        }),
      );
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) return "overlap";
      throw error;
    }
  }

  async function saveSlot(request: Request<{ id?: string }>, response: Response) {
    const details = readSlot((request.body ?? {}) as Record<string, unknown>);
    if (!details) {
      response.status(400).json({
        message: "Choose a date, set the end time after the start time on that date, select a mode, and enter a whole-taka fee from 0 to 9,999,999.",
      });
      return;
    }

    const operatorId: string = response.locals.userId;
    const id = request.params.id;
    const result = await applyChange(operatorId, { kind: "save", id, details });
    sendChange(response, result, id ? 200 : 201);
  }

  router.post("/", saveSlot);
  router.patch("/:id", saveSlot);

  router.delete("/:id", async (request, response) => {
    const operatorId: string = response.locals.userId;
    const result = await applyChange(operatorId, { kind: "remove", id: request.params.id });
    sendChange(response, result);
  });

  return router;
}
