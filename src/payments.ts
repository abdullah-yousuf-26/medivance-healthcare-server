import { randomUUID } from "node:crypto";
import { Router, type ErrorRequestHandler, type Response } from "express";
import type { ClientSession, MongoClient } from "mongodb";
import { operatorCanTakeBookings } from "./account-access.js";
import type { createAuth } from "./auth.js";
import {
  getAppointmentsCollection,
  getPaymentsCollection,
  getSlotsCollection,
  type Appointment,
  type Payment,
} from "./db.js";
import { requireRole } from "./require-role.js";
import {
  createSandboxGateway,
  maxSandboxAmount,
  minSandboxAmount,
  readValidationId,
  type GatewayDecision,
} from "./sslcommerz.js";

type Result = "success" | "fail" | "cancel" | "pending" | "review";

const resultMessages: Record<Result, string> = {
  success: "Appointment confirmed.",
  fail: "Checkout ended without a verified payment. You can retry or cancel the appointment.",
  cancel: "Checkout was cancelled. You can retry or cancel the appointment.",
  pending: "Payment is still pending. Check its status again before starting another checkout.",
  review: "This payment is on hold for verification. Check the status again later.",
};

const checkoutErrors = {
  missing: { code: 404, message: "Appointment not found." },
  operatorUnavailable: { code: 409, message: "This specialist is currently unavailable for checkout." },
  unavailable: { code: 409, message: "This appointment is no longer available for checkout." },
  invalidFee: { code: 400, message: "Sandbox checkout accepts fees from ৳10 to ৳500,000." },
  disabled: { code: 503, message: "Add your SSLCommerz sandbox Store ID and Store Password to the server .env file." },
};

type Checkout =
  | keyof typeof checkoutErrors
  | "confirmed"
  | { payment: Payment; fresh: boolean; startsAt: Date; specialistId: string };

const startingWindowMs = 90_000;

function validTransactionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{30}$/.test(value);
}

export default function createPaymentsRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
  clientOrigin: string,
  callbackOrigin: string,
) {
  const router = Router();
  const appointments = getAppointmentsCollection(mongoClient);
  const payments = getPaymentsCollection(mongoClient);
  const slots = getSlotsCollection(mongoClient);
  const gateway = createSandboxGateway(callbackOrigin);

  router.use((_request, response, next) => {
    response.set("Cache-Control", "private, no-store");
    next();
  });

  async function confirmAppointment(appointment: Appointment, session: ClientSession, paid = false) {
    const slotResult = await slots.updateOne({
      id: appointment.slotId,
      reservationId: appointment.id,
      status: "reserved",
    }, { $set: { status: "booked" } }, { session });
    if (slotResult.matchedCount !== 1) return false;

    const confirmation = await appointments.updateOne({
      id: appointment.id,
      patientId: appointment.patientId,
      status: "Pending",
      paymentId: appointment.paymentId ?? { $exists: false },
    }, {
      $set: {
        status: "Confirmed",
        confirmedAt: new Date(),
        ...(paid ? { paymentStatus: "Paid" as const } : {}),
      },
    }, { session });

    if (confirmation.matchedCount !== 1) throw new Error("Appointment confirmation was interrupted.");
    return true;
  }

  async function beginCheckout(appointmentId: string, patientId: string): Promise<Checkout> {
    const id = randomUUID().replaceAll("-", "").slice(0, 30);

    return mongoClient.withSession((session) =>
      session.withTransaction(async (): Promise<Checkout> => {
        const appointment = await appointments.findOne({ id: appointmentId, patientId }, { session });
        if (!appointment) return "missing";
        if (appointment.status === "Confirmed") return "confirmed";
        if (appointment.status !== "Pending") return "unavailable";

        const now = new Date();
        const { startsAt, fee, specialistId } = appointment;
        let stalePayment: Payment | null = null;
        if (appointment.paymentId) {
          const current = await payments.findOne({ _id: appointment.paymentId, appointmentId, patientId }, { session });
          if (!current) return "unavailable";
          if (current.sessionKey || current.outcome === "Review" || now.getTime() - current.createdAt.getTime() < startingWindowMs) {
            return { payment: current, fresh: false, startsAt, specialistId };
          }

          stalePayment = current;
        }

        if (startsAt <= now) return "unavailable";
        if (!await operatorCanTakeBookings(mongoClient, specialistId, session)) return "operatorUnavailable";
        if (fee === 0) return await confirmAppointment(appointment, session) ? "confirmed" : "unavailable";
        if (!Number.isSafeInteger(fee) || fee < minSandboxAmount || fee > maxSandboxAmount) return "invalidFee";
        if (!gateway.enabled) return "disabled";

        const slot = await slots.findOne(
          { id: appointment.slotId, reservationId: appointmentId, status: "reserved" },
          { session, projection: { _id: 1 } },
        );
        if (!slot) return "unavailable";

        // Retire an unfinished initialization only when replacing it with a new attempt.
        if (stalePayment) {
          await payments.updateOne({ _id: stalePayment._id }, {
            $set: { outcome: "Failed", updatedAt: now },
          }, { session });
        }

        const payment: Payment = {
          _id: id,
          appointmentId,
          patientId,
          amount: fee,
          currency: "BDT",
          status: "Unpaid",
          createdAt: now,
          updatedAt: now,
        };
        const claim = await appointments.updateOne({
          id: appointmentId,
          patientId,
          status: "Pending",
          paymentId: appointment.paymentId ?? { $exists: false },
        }, { $set: { paymentId: id, paymentStatus: "In progress" } }, { session });
        if (claim.matchedCount !== 1) throw new Error("Checkout was interrupted.");

        await payments.insertOne(payment, { session });
        return { payment, fresh: true, startsAt, specialistId };
      }),
    );
  }

  async function applyDecision(id: string, decision: GatewayDecision, onlyStarting = false): Promise<Result> {
    if (decision.kind === "waiting") return "pending";

    return mongoClient.withSession((session) =>
      session.withTransaction(async (): Promise<Result> => {
        const payment = await payments.findOne({ _id: id }, { session });
        if (!payment) return "pending";
        if (payment.status === "Paid") return payment.outcome === "Review" ? "review" : "success";

        const appointmentMatch = {
          id: payment.appointmentId,
          patientId: payment.patientId,
          status: "Pending" as const,
          paymentId: id,
        };
        const now = new Date();

        if (decision.kind === "closed") {
          if (payment.outcome === "Review") return "review";
          if (onlyStarting && payment.sessionKey) return "pending";

          await payments.updateOne({ _id: id }, {
            $set: { outcome: decision.outcome, updatedAt: now },
            $unset: { checkoutUrl: "" },
          }, { session });
          await appointments.updateOne(appointmentMatch, {
            $unset: { paymentId: "", paymentStatus: "" },
          }, { session });

          return decision.outcome === "Cancelled" ? "cancel" : "fail";
        }

        const verification = {
          validationId: decision.validationId,
          ...(decision.bankTransactionId ? { bankTransactionId: decision.bankTransactionId } : {}),
          updatedAt: now,
        };

        if (decision.needsReview) {
          await payments.updateOne({ _id: id }, { $set: { ...verification, outcome: "Review" } }, { session });
          await appointments.updateOne(appointmentMatch, { $set: { paymentStatus: "Review" } }, { session });
          return "review";
        }

        const appointment = await appointments.findOne(appointmentMatch, { session });
        const confirmed = appointment ? await confirmAppointment(appointment, session, true) : false;
        const paid = { ...verification, status: "Paid" as const, paidAt: now };

        if (confirmed) {
          await payments.updateOne({ _id: id }, {
            $set: paid,
            $unset: { checkoutUrl: "", outcome: "" },
          }, { session });
          return "success";
        }

        // Preserve a verified payment for review if its reservation is missing.
        await payments.updateOne({ _id: id }, {
          $set: { ...paid, outcome: "Review" },
          $unset: { checkoutUrl: "" },
        }, { session });
        await appointments.updateOne(appointmentMatch, { $set: { paymentStatus: "Review" } }, { session });
        return "review";
      }),
    );
  }

  async function reconcile(payment: Payment, validationId?: string): Promise<Result> {
    if (payment.status === "Paid") return payment.outcome === "Review" ? "review" : "success";
    if (!gateway.enabled) return "pending";
    if (!payment.sessionKey && !validationId && Date.now() - payment.createdAt.getTime() >= startingWindowMs) {
      return applyDecision(payment._id, { kind: "closed", outcome: "Failed" }, true);
    }

    const decision = await gateway.inspect(payment, validationId);
    if (decision.kind === "waiting" && payment.outcome === "Review") return "review";
    return applyDecision(payment._id, decision);
  }

  function sendResult(response: Response, result: Result) {
    response.json({ message: resultMessages[result] });
  }

  router.post(["/success/:id", "/fail/:id", "/cancel/:id"], async (request, response) => {
    const id = request.params.id;
    const payment = validTransactionId(id) ? await payments.findOne({ _id: id }) : null;
    let outcome: Result = "pending";

    if (payment) {
      try {
        outcome = await reconcile(payment, readValidationId(request.body?.val_id));
      } catch {
        // My appointments can check SSLCommerz again after a temporary failure.
      }
    }

    const destination = new URL("/my-appointments", clientOrigin);
    destination.searchParams.set("payment", outcome);
    response.redirect(303, destination.toString());
  });

  router.post("/ipn", async (request, response) => {
    const id: unknown = request.body?.tran_id;
    const payment = validTransactionId(id) ? await payments.findOne({ _id: id }) : null;
    if (!payment) {
      response.sendStatus(404);
      return;
    }

    await reconcile(payment, readValidationId(request.body?.val_id));
    response.sendStatus(204);
  });

  router.use(requireRole(auth, "user"));

  router.post("/:id/checkout", async (request, response) => {
    const patientId: string = response.locals.userId;
    const checkout = await beginCheckout(request.params.id, patientId);
    if (checkout === "confirmed") {
      sendResult(response, "success");
      return;
    }
    if (typeof checkout === "string") {
      const { code, message } = checkoutErrors[checkout];
      response.status(code).json({ message });
      return;
    }

    const { payment, fresh, startsAt, specialistId } = checkout;
    if (!fresh) {
      const result = await reconcile(payment);
      if (result !== "pending") {
        sendResult(response, result);
        return;
      }
      if (startsAt > new Date() && gateway.enabled) {
        if (!await operatorCanTakeBookings(mongoClient, specialistId)) {
          response.status(checkoutErrors.operatorUnavailable.code).json({ message: checkoutErrors.operatorUnavailable.message });
          return;
        }
        const active = await payments.findOne({
          _id: payment._id,
          status: "Unpaid",
          outcome: { $exists: false },
        }, { projection: { checkoutUrl: 1 } });
        if (active?.checkoutUrl) {
          response.json({ checkoutUrl: active.checkoutUrl });
          return;
        }
      }
      sendResult(response, "pending");
      return;
    }

    let gatewaySession: Awaited<ReturnType<typeof gateway.start>>;
    try {
      gatewaySession = await gateway.start(payment);
    } catch {
      await applyDecision(payment._id, { kind: "closed", outcome: "Failed" }, true);
      response.status(502).json({ message: "Could not open sandbox checkout. Check the Store ID and Store Password or try again." });
      return;
    }

    if (!await operatorCanTakeBookings(mongoClient, specialistId)) {
      await applyDecision(payment._id, { kind: "closed", outcome: "Failed" }, true);
      response.status(checkoutErrors.operatorUnavailable.code).json({ message: checkoutErrors.operatorUnavailable.message });
      return;
    }

    const saved = await payments.updateOne({
      _id: payment._id,
      status: "Unpaid",
      outcome: { $exists: false },
      sessionKey: { $exists: false },
    }, { $set: { ...gatewaySession, updatedAt: new Date() } });

    if (saved.matchedCount !== 1) {
      sendResult(response, "pending");
      return;
    }
    response.json({ checkoutUrl: gatewaySession.checkoutUrl });
  });

  router.post("/:id/check", async (request, response) => {
    const patientId: string = response.locals.userId;
    const appointment = await appointments.findOne({ id: request.params.id, patientId });
    if (!appointment) {
      response.status(404).json({ message: "Appointment not found." });
      return;
    }
    if (appointment.status === "Confirmed") {
      sendResult(response, "success");
      return;
    }

    const payment = appointment.paymentId
      ? await payments.findOne({ _id: appointment.paymentId, appointmentId: appointment.id, patientId })
      : null;
    if (!payment) {
      response.json({ message: "There is no active checkout for this appointment." });
      return;
    }

    sendResult(response, await reconcile(payment));
  });

  const handleError: ErrorRequestHandler = (_error, _request, response, next) => {
    if (response.headersSent) return next(_error);
    return response.status(503).json({ message: "The payment service is temporarily unavailable." });
  };

  router.use(handleError);
  return router;
}
