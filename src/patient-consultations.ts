import { Router, type ErrorRequestHandler } from "express";
import type { MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import { getAppointmentsCollection, getPatientNames } from "./db.js";
import { createMediVancePdf } from "./pdf-document.js";
import { requireRole } from "./require-role.js";

const dateFormat = new Intl.DateTimeFormat("en-BD", {
  timeZone: "Asia/Dhaka",
  dateStyle: "medium",
  timeStyle: "short",
});

export default function createPatientConsultationsRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const appointments = getAppointmentsCollection(mongoClient);

  router.use(requireRole(auth, "user"));

  router.put("/:id/symptoms", async (request, response) => {
    const patientId: string = response.locals.userId;
    const symptoms: unknown = request.body?.symptoms;
    if (typeof symptoms !== "string" || symptoms.length > 2000) {
      response.status(400).json({ message: "Enter at most 2,000 characters." });
      return;
    }

    const key = { id: request.params.id, patientId };
    const result = await appointments.updateOne(
      { ...key, status: { $in: ["Pending", "Confirmed"] } },
      { $set: { symptoms: symptoms.trim() } },
    );
    if (result.matchedCount === 1) {
      response.json({ symptoms: symptoms.trim() });
      return;
    }

    const existing = await appointments.findOne(key, { projection: { _id: 1 } });
    if (!existing) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }
    response.status(409).json({ message: "Symptom notes can be updated before the consultation starts." });
  });

  router.put("/:id/rating", async (request, response) => {
    const patientId: string = response.locals.userId;
    const rating: unknown = request.body?.rating;

    if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      response.status(400).json({ message: "Choose a rating from 1 to 5." });
      return;
    }

    const key = { id: request.params.id, patientId };
    const result = await appointments.updateOne(
      { ...key, status: "Completed" },
      { $set: { rating } },
    );
    if (result.matchedCount === 1) {
      response.json({ rating });
      return;
    }

    const existing = await appointments.findOne(key, { projection: { _id: 1 } });
    if (!existing) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }

    response.status(409).json({ message: "You can rate this appointment once it is completed." });
  });

  router.get("/:id/:kind", async (request, response) => {
    const patientId: string = response.locals.userId;
    const { id, kind } = request.params;
    if (kind !== "notes" && kind !== "prescription") {
      response.status(404).json({ message: "Document not found." });
      return;
    }

    const appointment = await appointments.findOne({ id, patientId });
    const text = kind === "notes" ? appointment?.consultationNotes : appointment?.prescription;
    if (!appointment || !text || !appointment.documentsSharedAt) {
      response.status(404).json({ message: "Document not found." });
      return;
    }

    const patientNames = await getPatientNames(mongoClient, [patientId]);
    const sharedAt = appointment.documentsSharedAt;
    const title = kind === "notes" ? "Consultation notes" : "Prescription";
    const pdf = await createMediVancePdf(title, (doc) => {
      doc.fillColor("#343ca5").fontSize(14).text("MediVance Healthcare");
      doc.moveDown(0.5).fillColor("#1b2340").fontSize(24).text(title);
      doc.moveDown(0.5).fontSize(12).text(`Patient: ${patientNames.get(patientId) || "Patient"}`);
      doc.text(`Specialist: ${appointment.specialistName}`);
      doc.text(`Consultation: ${dateFormat.format(appointment.startsAt)} (Bangladesh time)`);
      doc.text(`Appointment reference: ${appointment.id}`);
      doc.text(`Shared on: ${dateFormat.format(sharedAt)}`);
      doc.moveDown().text(text, { lineGap: 3 });
    });

    response.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="MediVance-${kind}-${appointment.id}.pdf"`,
      "X-Content-Type-Options": "nosniff",
    });
    response.send(pdf);
  });

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    return response.status(503).json({ message: "The consultation service is temporarily unavailable." });
  };
  router.use(handleError);

  return router;
}
