import { Router, type ErrorRequestHandler } from "express";
import type { Document, Filter, MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import { getAppointmentsCollection, getDatabase, getOperatorSpecialistId, getPaymentsCollection, type Payment } from "./db.js";
import { requireRole } from "./require-role.js";

const dhaka = "Asia/Dhaka";
const monthFormat = new Intl.DateTimeFormat("en-GB", { timeZone: dhaka, year: "numeric", month: "numeric" });
const auditStates = ["Paid", "Unpaid", "Review", "Failed", "Cancelled", "Expired"] as const;

const settledPayments: Document[] = [
  { $match: { paymentStatus: "Paid", paymentId: { $type: "string" } } },
  { $lookup: { from: "payments", localField: "paymentId", foreignField: "_id", as: "payment" } },
  { $unwind: "$payment" },
  { $match: {
    "payment.status": "Paid",
    "payment.currency": "BDT",
    "payment.outcome": { $ne: "Review" },
    $expr: { $and: [
      { $eq: ["$id", "$payment.appointmentId"] },
      { $eq: ["$patientId", "$payment.patientId"] },
    ] },
  } },
  { $group: { _id: null, amount: { $sum: "$payment.amount" } } },
  { $project: { _id: 0, amount: 1 } },
];

const analyticsError: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) return next(error);
  return response.status(503).json({ message: "Analytics are temporarily unavailable." });
};

function reportMonths(now: Date) {
  const parts = monthFormat.formatToParts(now);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  const key = (offset: number) => new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 7);
  const keys = Array.from({ length: 6 }, (_value, index) => key(index - 5));
  return {
    keys,
    start: new Date(`${keys[0]}-01T00:00:00+06:00`),
    end: new Date(`${key(1)}-01T00:00:00+06:00`),
  };
}

type OperatorCounts = {
  appointments: number;
  completed: number;
  averageRating: number | null;
  ratingCount: number;
};

type OperatorRollup = {
  counts: OperatorCounts[];
  revenue: { amount: number }[];
  monthly: { month: string; appointments: number }[];
};

export function createOperatorAnalyticsRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const appointments = getAppointmentsCollection(mongoClient);

  router.get("/operator", requireRole(auth, "operator"), async (_request, response) => {
    const operatorId: string = response.locals.userId;
    const range = reportMonths(new Date());
    const [rollup] = await appointments.aggregate<OperatorRollup>([
      { $match: { specialistId: getOperatorSpecialistId(operatorId) } },
      { $facet: {
        counts: [
          { $group: {
            _id: null,
            appointments: { $sum: 1 },
            completed: { $sum: { $cond: [{ $eq: ["$status", "Completed"] }, 1, 0] } },
            averageRating: { $avg: "$rating" },
            ratingCount: { $sum: { $cond: [{ $isNumber: "$rating" }, 1, 0] } },
          } },
          { $project: { _id: 0, appointments: 1, completed: 1, averageRating: 1, ratingCount: 1 } },
        ],
        revenue: settledPayments,
        monthly: [
          { $match: { startsAt: { $gte: range.start, $lt: range.end } } },
          { $group: {
            _id: { $dateToString: { date: "$startsAt", format: "%Y-%m", timezone: dhaka } },
            appointments: { $sum: 1 },
          } },
          { $project: { _id: 0, month: "$_id", appointments: 1 } },
        ],
      } },
    ]).toArray();

    const counts = rollup?.counts[0] ?? { appointments: 0, completed: 0, averageRating: null, ratingCount: 0 };
    const monthly = new Map(rollup?.monthly.map((entry) => [entry.month, entry.appointments]));
    response.json({
      ...counts,
      revenue: rollup?.revenue[0]?.amount ?? 0,
      months: range.keys.map((month) => ({ month, appointments: monthly.get(month) ?? 0 })),
    });
  });

  router.use(analyticsError);
  return router;
}

type AdminRollup = {
  counts: { appointments: number; active: number }[];
  revenue: { amount: number }[];
  specialties: { department: string; appointments: number }[];
};

export function createAdminAnalyticsRouter(
  mongoClient: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const appointments = getAppointmentsCollection(mongoClient);
  const payments = getPaymentsCollection(mongoClient);
  const admin = requireRole(auth, "admin");

  router.get("/analytics", admin, async (_request, response) => {
    const now = new Date();
    const [[rollup], users] = await Promise.all([
      appointments.aggregate<AdminRollup>([{ $facet: {
        counts: [
          { $group: {
            _id: null,
            appointments: { $sum: 1 },
            active: { $sum: { $cond: [{
              $or: [
                { $eq: ["$status", "In progress"] },
                { $and: [
                  { $in: ["$status", ["Pending", "Confirmed"]] },
                  { $gt: ["$endsAt", now] },
                ] },
              ],
            }, 1, 0] } },
          } },
          { $project: { _id: 0, appointments: 1, active: 1 } },
        ],
        revenue: settledPayments,
        specialties: [
          { $set: { legacySpecialistId: { $cond: ["$department", null, "$specialistId"] } } },
          { $lookup: { from: "specialists", localField: "legacySpecialistId", foreignField: "id", as: "directory" } },
          { $group: {
            _id: { $ifNull: ["$department", { $arrayElemAt: ["$directory.department", 0] }, "Unknown department"] },
            appointments: { $sum: 1 },
          } },
          { $sort: { appointments: -1, _id: 1 } },
          { $limit: 5 },
          { $project: { _id: 0, department: "$_id", appointments: 1 } },
        ],
      } }]).toArray(),
      getDatabase(mongoClient).collection("user").countDocuments(),
    ]);

    response.json({
      users,
      appointments: rollup?.counts[0]?.appointments ?? 0,
      active: rollup?.counts[0]?.active ?? 0,
      revenue: rollup?.revenue[0]?.amount ?? 0,
      specialties: rollup?.specialties ?? [],
    });
  });

  router.get("/transactions", admin, async (request, response) => {
    const pageSize = 10;
    const rawPage = request.query.page;
    const page = typeof rawPage === "string" && /^\d{1,6}$/.test(rawPage)
      ? Math.max(1, Number(rawPage)) : 1;
    const transactionId = typeof request.query.id === "string" ? request.query.id.trim() : "";
    const state = auditStates.find((entry) => entry === request.query.state);
    const filter: Filter<Payment> = {};
    if (transactionId) filter._id = transactionId;

    if (state === "Paid") {
      filter.status = "Paid";
      filter.outcome = { $ne: "Review" };
    } else if (state === "Unpaid") {
      filter.status = "Unpaid";
      filter.outcome = { $exists: false };
    } else if (state) {
      filter.outcome = state;
    }

    const transactions = await payments.find(filter, { projection: {
      _id: 1, appointmentId: 1, amount: 1, currency: 1, status: 1, outcome: 1,
      createdAt: 1, updatedAt: 1, paidAt: 1, bankTransactionId: 1,
    } }).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize + 1).toArray();

    response.json({
      page,
      hasMore: transactions.length > pageSize,
      transactions: transactions.slice(0, pageSize).map((row) => ({
        id: row._id,
        appointmentId: row.appointmentId,
        amount: row.amount,
        currency: row.currency,
        state: row.outcome ?? row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        paidAt: row.paidAt,
        bankTransactionId: row.bankTransactionId,
      })),
    });
  });

  router.use(analyticsError);
  return router;
}
