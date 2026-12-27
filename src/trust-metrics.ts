import { Router } from "express";
import type { MongoClient } from "mongodb";
import { getAppointmentsCollection, getSpecialistsCollection } from "./db.js";

type ConsultationTotals = {
  completedConsultations: number;
  averageRating: number | null;
  ratingCount: number;
};

export default function createTrustMetricsRouter(client: MongoClient) {
  const router = Router();
  const appointments = getAppointmentsCollection(client);
  const specialists = getSpecialistsCollection(client);

  router.get("/", async (_request, response) => {
    response.set("Cache-Control", "no-store");

    try {
      const [totals, verifiedSpecialists] = await Promise.all([
        appointments.aggregate<ConsultationTotals>([
          { $match: { status: "Completed" } },
          {
            $project: {
              ratingForAverage: {
                $cond: [
                  { $and: [{ $isNumber: "$rating" }, { $gte: ["$rating", 1] }, { $lte: ["$rating", 5] }] },
                  "$rating",
                  null,
                ],
              },
            },
          },
          {
            $group: {
              _id: null,
              completedConsultations: { $sum: 1 },
              averageRating: { $avg: "$ratingForAverage" },
              ratingCount: { $sum: { $cond: [{ $ne: ["$ratingForAverage", null] }, 1, 0] } },
            },
          },
          { $project: { _id: 0 } },
        ]).next(),
        specialists.countDocuments({ verified: true }),
      ]);

      return response.json({
        completedConsultations: totals?.completedConsultations ?? 0,
        verifiedSpecialists,
        averageRating: totals?.averageRating ?? null,
        ratingCount: totals?.ratingCount ?? 0,
      });
    } catch {
      return response.status(503).json({ message: "Trust metrics are temporarily unavailable." });
    }
  });

  return router;
}
