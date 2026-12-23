import { Router } from "express";
import type { Collection } from "mongodb";
import type { AppointmentSlot, Specialist } from "./db.js";

export default function createSpecialistSlotsRouter(
  specialists: Collection<Specialist>,
  slots: Collection<AppointmentSlot>,
) {
  const router = Router();

  router.get("/:id/slots", async (request, response) => {
    try {
      const specialistId = request.params.id;
      const specialist = await specialists.findOne(
        { id: specialistId },
        { projection: { _id: 0, id: 1 } },
      );

      if (!specialist) {
        return response.status(404).json({ message: "Specialist profile not found." });
      }

      const availableSlots = await slots
        .find(
          { specialistId, status: "available", startsAt: { $gt: new Date() } },
          { projection: { _id: 0, id: 1, startsAt: 1, endsAt: 1, mode: 1, fee: 1, isDemo: 1, clinic: 1 } },
        )
        .sort({ startsAt: 1, id: 1 })
        .limit(12)
        .toArray();

      return response.json({ slots: availableSlots });
    } catch (error) {
      console.error("Specialist availability query failed:", error instanceof Error ? error.message : error);
      return response.status(503).json({
        message: "Appointment availability is temporarily unavailable.",
      });
    }
  });

  return router;
}
