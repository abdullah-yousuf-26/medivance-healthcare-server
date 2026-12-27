import express, { Router, type ErrorRequestHandler } from "express";
import { MongoServerError, type MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import { getDatabase } from "./db.js";
import { requireRole } from "./require-role.js";

type TicketStatus = "Open" | "Resolved";
type Ticket = {
  _id: string;
  name: string;
  email: string;
  subject: string;
  message: string;
  status: TicketStatus;
  createdAt: Date;
  resolvedAt?: Date;
};

const pageSize = 10;
const ticketIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function getTickets(client: MongoClient) {
  return getDatabase(client).collection<Ticket>("supportTickets");
}

function readText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

const handleError: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error?.type === "entity.parse.failed") {
    return response.status(400).json({ message: "Could not read the support request." });
  }
  if (error?.type === "entity.too.large") {
    return response.status(413).json({ message: "The support request is too large." });
  }
  return response.status(503).json({ message: "Support is temporarily unavailable. Please try again." });
};

export function createSupportRouter(client: MongoClient) {
  const router = Router();
  const tickets = getTickets(client);

  router.post("/", express.json({ limit: "16kb" }), async (request, response) => {
    response.set("Cache-Control", "no-store");
    const id = readText(request.body?.reference);
    const name = readText(request.body?.name);
    const email = readText(request.body?.email).toLowerCase();
    const subject = readText(request.body?.subject);
    const message = readText(request.body?.message);

    if (!ticketIdPattern.test(id)) {
      return response.status(400).json({ message: "Refresh the contact page and try again." });
    }
    if (name.length < 2 || name.length > 100) {
      return response.status(400).json({ message: "Enter a name between 2 and 100 characters." });
    }
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response.status(400).json({ message: "Enter a valid email address." });
    }
    if (subject.length < 3 || subject.length > 120) {
      return response.status(400).json({ message: "Enter a subject between 3 and 120 characters." });
    }
    if (message.length < 10 || message.length > 2000) {
      return response.status(400).json({ message: "Enter a message between 10 and 2,000 characters." });
    }

    try {
      await tickets.insertOne({
        _id: id,
        name,
        email,
        subject,
        message,
        status: "Open",
        createdAt: new Date(),
      });
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      const existing = await tickets.findOne({ _id: id, name, email, subject, message }, { projection: { _id: 1 } });
      if (!existing) {
        return response.status(409).json({ message: "Refresh the contact page and submit your request again." });
      }
      return response.json({ reference: id });
    }

    return response.status(201).json({ reference: id });
  });

  router.use(handleError);
  return router;
}

export function createAdminSupportRouter(client: MongoClient, auth: ReturnType<typeof createAuth>) {
  const router = Router();
  const tickets = getTickets(client);

  router.use(requireRole(auth, "admin"));

  router.get("/", async (request, response) => {
    const status = request.query.status ?? "Open";
    if (status !== "Open" && status !== "Resolved") {
      return response.status(400).json({ message: "Choose Open or Resolved." });
    }
    const rawPage = readText(request.query.page);
    const requestedPage = /^\d{1,6}$/.test(rawPage) ? Math.max(1, Number(rawPage)) : 1;
    const filter: Pick<Ticket, "status"> = { status };
    const count = await tickets.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(count / pageSize));
    const page = Math.min(requestedPage, totalPages);
    const results = await tickets.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray();

    return response.json({
      tickets: results.map(({ _id, ...ticket }) => ({ reference: _id, ...ticket })),
      page,
      totalPages,
    });
  });

  router.patch("/:id/resolve", async (request, response) => {
    const id = request.params.id;
    if (!ticketIdPattern.test(id)) {
      return response.status(400).json({ message: "Choose a valid ticket." });
    }

    const result = await tickets.updateOne(
      { _id: id, status: "Open" },
      { $set: { status: "Resolved", resolvedAt: new Date() } },
    );
    if (result.matchedCount === 0 && !await tickets.findOne({ _id: id, status: "Resolved" }, { projection: { _id: 1 } })) {
      return response.status(404).json({ message: "That support ticket could not be found." });
    }
    return response.json({ status: "Resolved" });
  });

  router.use(handleError);
  return router;
}
