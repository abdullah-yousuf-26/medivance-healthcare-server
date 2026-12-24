import { Router, type ErrorRequestHandler } from "express";
import type { Filter, MongoClient, UpdateFilter } from "mongodb";
import type { createAuth } from "./auth.js";
import { getAppointmentsCollection, getOperatorSpecialistId, getPatientNames, type Appointment } from "./db.js";
import { requireRole } from "./require-role.js";

const pageSize = 10;
const openStatuses: Appointment["status"][] = ["Pending", "Confirmed", "In progress"];
const pastStatuses: Appointment["status"][] = ["Completed", "Cancelled"];

export default function createOperatorConsultationsRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const appointments = getAppointmentsCollection(mongoClient);

  router.use(requireRole(auth, "operator"));

  router.get("/", async (request, response) => {
    const operatorId: string = response.locals.userId;
    const specialistId = getOperatorSpecialistId(operatorId);
    const history = request.query.view === "history";
    const rawPage = request.query.page;
    const page = typeof rawPage === "string" && /^\d{1,6}$/.test(rawPage)
      ? Math.max(1, Number(rawPage))
      : 1;

    const rows = await appointments.find({
      specialistId,
      status: { $in: history ? pastStatuses : openStatuses },
    })
      .sort({ startsAt: history ? -1 : 1, id: 1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize + 1)
      .toArray();
    const entries = rows.slice(0, pageSize);
    const patientNames = await getPatientNames(mongoClient, entries.map((entry) => entry.patientId));

    response.json({
      page,
      hasMore: rows.length > pageSize,
      appointments: entries.map((appointment) => ({
        id: appointment.id,
        patientName: patientNames.get(appointment.patientId) || "Patient",
        startsAt: appointment.startsAt,
        mode: appointment.mode,
        status: appointment.status,
        attendance: appointment.attendance,
        symptoms: appointment.status !== "Pending" && appointment.status !== "Cancelled"
          ? appointment.symptoms : undefined,
        consultationNotes: appointment.consultationNotes,
        prescription: appointment.prescription,
      })),
    });
  });

  router.get("/:id/history", async (request, response) => {
    const operatorId: string = response.locals.userId;
    const specialistId = getOperatorSpecialistId(operatorId);
    const appointment = await appointments.findOne({ id: request.params.id, specialistId });

    if (!appointment) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }
    if (appointment.status === "Pending" || appointment.status === "Cancelled") {
      response.status(409).json({ message: "Patient history is available for confirmed consultations." });
      return;
    }

    const visits = await appointments.find({
      id: { $ne: appointment.id },
      specialistId,
      patientId: appointment.patientId,
      status: "Completed",
    }, {
      projection: { _id: 0, id: 1, startsAt: 1, mode: 1, symptoms: 1, consultationNotes: 1, prescription: 1 },
    }).sort({ startsAt: -1, id: -1 }).limit(10).toArray();

    response.json({ visits });
  });

  router.patch("/:id", async (request, response) => {
    const operatorId: string = response.locals.userId;
    const key = { id: request.params.id, specialistId: getOperatorSpecialistId(operatorId) };
    const action: unknown = request.body?.action;
    const now = new Date();
    let condition: Filter<Appointment>;
    let update: UpdateFilter<Appointment>;

    switch (action) {
      case "start":
        condition = { status: "Confirmed" };
        update = { $set: { status: "In progress", attendance: "Present", startedAt: now } };
        break;
      case "absent":
        condition = { status: "Confirmed" };
        update = { $set: { attendance: "Absent" } };
        break;
      case "complete":
        condition = { status: "In progress" };
        update = { $set: { status: "Completed", completedAt: now } };
        break;
      case "share": {
        const notes: unknown = request.body?.consultationNotes;
        const prescription: unknown = request.body?.prescription;

        if (typeof notes !== "string" || typeof prescription !== "string" ||
          notes.length > 6000 || prescription.length > 3000 || (!notes.trim() && !prescription.trim())) {
          response.status(400).json({ message: "Enter consultation notes, a prescription, or both within the field limits." });
          return;
        }

        condition = { status: "In progress" };
        update = { $set: { consultationNotes: notes.trim(), prescription: prescription.trim(), documentsSharedAt: now } };
        break;
      }
      default:
        response.status(400).json({ message: "Choose a consultation action." });
        return;
    }

    const result = await appointments.updateOne({ ...key, ...condition }, update);
    if (result.matchedCount === 1) {
      response.json({ saved: true });
      return;
    }

    const existing = await appointments.findOne(key, { projection: { _id: 1 } });
    if (!existing) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }
    response.status(409).json({ message: "This action is unavailable for the current appointment status. Refresh the queue." });
  });

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    return response.status(503).json({ message: "The consultation queue is temporarily unavailable." });
  };
  router.use(handleError);

  return router;
}
