import { randomUUID } from "node:crypto";
import { Router, type ErrorRequestHandler } from "express";
import type { MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import { requireRole } from "./require-role.js";
import {
  getAppointmentsCollection,
  getSlotsCollection,
  getSpecialistsCollection,
  type Appointment,
} from "./db.js";

export default function createAppointmentsRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const appointments = getAppointmentsCollection(mongoClient);
  const slots = getSlotsCollection(mongoClient);
  const specialists = getSpecialistsCollection(mongoClient);

  router.use(requireRole(auth, "user"));

  router.get("/", async (_request, response) => {
    const patientId: string = response.locals.userId;
    const results = await appointments
      .find({ patientId }, { projection: { _id: 0, patientId: 0, slotId: 0 } })
      .sort({ createdAt: -1, id: 1 })
      .toArray();

    return response.json({
      appointments: results.map(({ consultationNotes, prescription, ...appointment }) => ({
        ...appointment,
        notesAvailable: Boolean(appointment.documentsSharedAt && consultationNotes),
        prescriptionAvailable: Boolean(appointment.documentsSharedAt && prescription),
      })),
    });
  });

  router.post("/", async (request, response) => {
    const patientId: string = response.locals.userId;
    const slotId = request.body?.slotId;

    if (typeof slotId !== "string" || !slotId.trim()) {
      return response.status(400).json({ message: "Choose an appointment slot." });
    }

    const result = await mongoClient.withSession((session) =>
      session.withTransaction(async () => {
        const existing = await appointments.findOne(
          { patientId, slotId, status: { $in: ["Pending", "Confirmed", "In progress"] } },
          { session },
        );
        if (existing) return { id: existing.id, created: false };

        const match = { id: slotId, status: "available" as const, startsAt: { $gt: new Date() } };
        const slot = await slots.findOne(match, { session });
        if (!slot) return null;

        const specialist = await specialists.findOne(
          { id: slot.specialistId },
          { session, projection: { _id: 0, id: 1, name: 1, department: 1 } },
        );
        if (!specialist) return null;

        const appointment: Appointment = {
          id: randomUUID(),
          patientId,
          slotId,
          specialistId: slot.specialistId,
          specialistName: specialist.name,
          department: specialist.department,
          startsAt: slot.startsAt,
          endsAt: slot.endsAt,
          fee: slot.fee,
          mode: slot.mode,
          status: "Pending",
          createdAt: new Date(),
        };

        const reservation = await slots.updateOne(
          match,
          { $set: { status: "reserved", reservationId: appointment.id } },
          { session },
        );
        if (reservation.modifiedCount !== 1) return null;

        await appointments.insertOne(appointment, { session });
        return { id: appointment.id, created: true };
      }),
    );

    if (!result) {
      return response.status(409).json({ message: "That slot is no longer available. Refresh and choose another." });
    }

    return response.status(result.created ? 201 : 200).json({ appointmentId: result.id });
  });

  router.patch("/:id/cancel", async (request, response) => {
    const patientId: string = response.locals.userId;
    const id = request.params.id;

    const result = await mongoClient.withSession((session) =>
      session.withTransaction(async () => {
        const appointment = await appointments.findOne({ id, patientId }, { session });

        if (!appointment) return "missing";
        if (appointment.status === "Cancelled") return "cancelled";
        if (appointment.status !== "Pending") return "conflict";
        if (appointment.paymentId) return "payment";

        const released = await slots.updateOne(
          { id: appointment.slotId, status: "reserved", reservationId: id },
          { $set: { status: "available" }, $unset: { reservationId: "" } },
          { session },
        );
        if (released.modifiedCount !== 1) return "conflict";

        const cancelled = await appointments.updateOne(
          { id, patientId, status: "Pending", paymentId: { $exists: false } },
          { $set: { status: "Cancelled", cancelledAt: new Date() } },
          { session },
        );
        if (cancelled.modifiedCount !== 1) throw new Error("Appointment cancellation was interrupted.");
        return "cancelled";
      }),
    );

    if (result === "missing") {
      return response.status(404).json({ message: "Appointment not found." });
    }

    if (result === "payment") {
      return response.status(409).json({ message: "Check the payment status before cancelling this appointment." });
    }

    if (result === "conflict") {
      return response.status(409).json({ message: "This appointment cannot be cancelled." });
    }

    return response.json({ status: "Cancelled" });
  });

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);

    console.error("Appointment request failed:", error instanceof Error ? error.message : error);
    return response.status(503).json({ message: "The appointment service is temporarily unavailable." });
  };

  router.use(handleError);
  return router;
}
