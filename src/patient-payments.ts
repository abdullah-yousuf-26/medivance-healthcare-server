import { Router, type ErrorRequestHandler } from "express";
import type { MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import { getAppointmentsCollection, getPaymentsCollection, type Appointment, type Payment } from "./db.js";
import { createPaymentReceipt } from "./payment-receipt.js";
import { requireRole } from "./require-role.js";

const pageSize = 10;
const paymentFields = {
  _id: 1,
  appointmentId: 1,
  amount: 1,
  currency: 1,
  status: 1,
  outcome: 1,
  createdAt: 1,
  paidAt: 1,
};
const appointmentFields = {
  id: 1,
  specialistName: 1,
  startsAt: 1,
  mode: 1,
  paymentId: 1,
  paymentStatus: 1,
};

function hasReceipt(payment: Payment, appointment?: Appointment) {
  return payment.status === "Paid" &&
    payment.outcome !== "Review" &&
    Boolean(payment.paidAt) &&
    appointment?.paymentStatus === "Paid" &&
    appointment.paymentId === payment._id;
}

export default function createPatientPaymentsRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const payments = getPaymentsCollection(mongoClient);
  const appointments = getAppointmentsCollection(mongoClient);

  router.use(requireRole(auth, "user"));

  router.get("/payments", async (request, response) => {
    const patientId: string = response.locals.userId;
    const rawPage = request.query.page;
    const page = typeof rawPage === "string" && /^\d{1,6}$/.test(rawPage)
      ? Math.max(1, Number(rawPage))
      : 1;

    const matches = await payments.find({ patientId }, { projection: paymentFields })
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize + 1)
      .toArray();

    const entries = matches.slice(0, pageSize);
    const bookingIds = entries.map((entry) => entry.appointmentId);
    const bookings = bookingIds.length
      ? await appointments.find(
        { patientId, id: { $in: bookingIds } },
        { projection: appointmentFields },
      ).toArray()
      : [];
    const bookingsById = new Map(bookings.map((booking) => [booking.id, booking]));

    response.json({
      page,
      hasMore: matches.length > pageSize,
      payments: entries.map((payment) => {
        const appointment = bookingsById.get(payment.appointmentId);
        return {
          id: payment._id,
          appointmentId: payment.appointmentId,
          amount: payment.amount,
          currency: payment.currency,
          status: payment.status,
          outcome: payment.outcome,
          createdAt: payment.createdAt,
          paidAt: payment.paidAt,
          specialistName: appointment?.specialistName,
          startsAt: appointment?.startsAt,
          receiptAvailable: hasReceipt(payment, appointment),
        };
      }),
    });
  });

  router.get("/payments/:id/receipt", async (request, response) => {
    const patientId: string = response.locals.userId;
    const id = request.params.id;
    const payment = await payments.findOne({ _id: id, patientId }, { projection: paymentFields });

    if (!payment) {
      response.status(404).json({ message: "Payment not found." });
      return;
    }

    const appointment = await appointments.findOne(
      { id: payment.appointmentId, patientId },
      { projection: appointmentFields },
    );
    if (!appointment || !payment.paidAt || !hasReceipt(payment, appointment)) {
      response.status(409).json({ message: "A receipt is available once this payment is verified." });
      return;
    }

    const receipt = await createPaymentReceipt(payment, appointment, payment.paidAt);
    response.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="MediVance-Receipt-${payment._id}.pdf"`,
      "X-Content-Type-Options": "nosniff",
    });
    response.send(receipt);
  });

  const handleError: ErrorRequestHandler = (_error, _request, response, next) => {
    if (response.headersSent) return next(_error);

    console.error("Patient payment history or receipt request failed.");
    return response.status(503).json({ message: "The payment history service is temporarily unavailable." });
  };

  router.use(handleError);
  return router;
}
