import { Router } from "express";
import type { Collection, CollationOptions, Filter, Sort } from "mongodb";
import type { Specialist } from "./db.js";

const pageSize = 6;
const collation: CollationOptions = { locale: "en", strength: 2 };
const publicFields = {
  _id: 0,
  id: 1,
  name: 1,
  department: 1,
  city: 1,
  fee: 1,
  modes: 1,
  verified: 1,
  rating: 1,
} as const;

function readText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function readInteger(value: string) {
  return /^\d{1,7}$/.test(value) ? Number(value) : undefined;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export default function createSpecialistsRouter(specialists: Collection<Specialist>) {
  const router = Router();

  router.get("/featured", async (_request, response) => {
    try {
      const results = await specialists
        .find({ verified: true, rating: { $gte: 1, $lte: 5 } }, {
          collation,
          projection: publicFields,
        })
        .sort({ rating: -1, name: 1, id: 1 })
        .limit(3)
        .toArray();

      return response.json({ specialists: results });
    } catch (error) {
      console.error("Featured specialists query failed:", error instanceof Error ? error.message : error);
      return response.status(503).json({
        message: "Featured specialists are temporarily unavailable.",
      });
    }
  });

  router.get("/", async (request, response) => {
    const query = request.query;
    const search = readText(query.q).slice(0, 100);
    const department = readText(query.department);
    const city = readText(query.city);
    const minInput = readText(query.minFee);
    const maxInput = readText(query.maxFee);
    const minFee = readInteger(minInput);
    const maxFee = readInteger(maxInput);
    const sortKey = readText(query.sort);
    const requestedPage = readInteger(readText(query.page)) || 1;

    try {
      const [departments, cities] = await Promise.all([
        specialists.distinct("department"),
        specialists.distinct("city"),
      ]);
      const options = { departments: departments.sort(), cities: cities.sort() };

      if ((minInput && minFee === undefined) || (maxInput && maxFee === undefined)) {
        return response.status(400).json({
          message: "Enter fees as whole numbers from 0 to 9,999,999 taka.",
          options,
        });
      }

      if (minFee !== undefined && maxFee !== undefined && minFee > maxFee) {
        return response.status(400).json({
          message: "Minimum fee must be less than or equal to maximum fee.",
          options,
        });
      }

      const filter: Filter<Specialist> = {};
      if (department) filter.department = department;
      if (city) filter.city = city;

      if (minFee !== undefined || maxFee !== undefined) {
        filter.fee = {};
        if (minFee !== undefined) filter.fee.$gte = minFee;
        if (maxFee !== undefined) filter.fee.$lte = maxFee;
      }

      if (search) {
        filter.$expr = {
          $regexMatch: {
            input: { $concat: ["$name", " ", "$department", " ", "$city"] },
            regex: escapeRegex(search),
            options: "i",
          },
        };
      }

      let sort: Sort = { name: 1, id: 1 };
      if (sortKey === "fee-asc") sort = { fee: 1, name: 1, id: 1 };
      if (sortKey === "fee-desc") sort = { fee: -1, name: 1, id: 1 };

      const total = await specialists.countDocuments(filter, { collation });
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(requestedPage, totalPages);

      const results = await specialists
        .find(filter, { collation, projection: publicFields })
        .sort(sort)
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray();

      return response.json({
        specialists: results,
        total,
        page,
        totalPages,
        options,
      });
    } catch (error) {
      console.error("MongoDB specialist query failed:", error instanceof Error ? error.message : error);
      return response.status(503).json({
        message: "The specialist directory is temporarily unavailable.",
      });
    }
  });

  router.get("/:id", async (request, response) => {
    try {
      const specialist = await specialists.findOne(
        { id: request.params.id },
        { projection: publicFields },
      );

      if (!specialist) {
        return response.status(404).json({ message: "Specialist profile not found." });
      }

      return response.json({ specialist });
    } catch (error) {
      console.error("Specialist profile query failed:", error instanceof Error ? error.message : error);
      return response.status(503).json({
        message: "The specialist profile is temporarily unavailable.",
      });
    }
  });

  return router;
}
