import { Router, type ErrorRequestHandler } from "express";
import type { MongoClient } from "mongodb";
import { accountIds, getAccountsCollection, isAccountRole } from "./account-access.js";
import type { createAuth } from "./auth.js";
import { getDatabase } from "./db.js";
import { updateOperatorListing } from "./operator-listing.js";
import { requireRole } from "./require-role.js";

export default function createAdminAccountsRouter(
  client: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const accounts = getAccountsCollection(client);
  const sessions = getDatabase(client).collection<{ userId: ReturnType<typeof accountIds>[number] }>("session");
  const pageSize = 10;

  router.use(requireRole(auth, "admin"));

  router.get("/", async (request, response) => {
    const adminId: string = response.locals.userId;
    const rawPage = request.query.page;
    const page = typeof rawPage === "string" && /^\d{1,6}$/.test(rawPage) ? Math.max(1, Number(rawPage)) : 1;
    const search = typeof request.query.q === "string" ? request.query.q.trim().slice(0, 100) : "";
    const pattern = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const filter = search ? { $or: [{ name: { $regex: pattern, $options: "i" } }, { email: { $regex: pattern, $options: "i" } }] } : {};

    const records = await accounts.find(filter, {
      projection: { name: 1, email: 1, role: 1, suspended: 1 },
    }).sort({ email: 1, _id: 1 }).skip((page - 1) * pageSize).limit(pageSize + 1).toArray();

    response.json({
      page, hasMore: records.length > pageSize,
      accounts: records.slice(0, pageSize).map((account) => ({
        id: String(account._id),
        name: account.name,
        email: account.email,
        role: account.role ?? "user",
        suspended: account.suspended === true,
        isSelf: String(account._id) === adminId,
      })),
    });
  });

  router.patch("/:id", async (request, response) => {
    const adminId: string = response.locals.userId;
    const requestVersion: number = response.locals.accessVersion;
    const targetId = request.params.id;
    const action: unknown = request.body?.action;
    const requestedRole: unknown = request.body?.role;

    if (targetId === adminId) {
      response.status(409).json({ message: "Ask another Admin to change your own account." });
      return;
    }
    if (action !== "suspend" && action !== "reactivate" && action !== "role") {
      response.status(400).json({ message: "Choose a valid account action." });
      return;
    }
    if (action === "role" && !isAccountRole(requestedRole)) {
      response.status(400).json({ message: "Choose Patient, Operator, or Admin." });
      return;
    }

    const result = await client.withSession((session) =>
      session.withTransaction(async () => {
        const versionMatch = requestVersion === 0
          ? { $or: [{ accessVersion: 0 }, { accessVersion: { $exists: false } }] }
          : { accessVersion: requestVersion };
        // Lock the acting Admin as well as the target so concurrent changes preserve an active Admin.
        const actor = await accounts.updateOne({
          _id: { $in: accountIds(adminId) }, role: "admin", suspended: { $ne: true }, ...versionMatch,
        }, { $inc: { adminRevision: 1 } }, { session });

        if (actor.matchedCount !== 1) return "unauthorized";

        const current = await accounts.findOne({ _id: { $in: accountIds(targetId) } }, { session });
        if (!current) return "missing";
        const accountId = String(current._id);
        if (accountId === adminId) return "self";

        const currentRole = current.role ?? "user";
        const currentSuspended = current.suspended === true;
        const role = action === "role" && isAccountRole(requestedRole) ? requestedRole : currentRole;
        const suspended = action === "suspend" ? true : action === "reactivate" ? false : currentSuspended;
        if (role === currentRole && suspended === currentSuspended) return "unchanged";

        await accounts.updateOne({ _id: current._id }, {
          $set: { role, suspended, updatedAt: new Date() },
          $inc: { accessVersion: 1 },
        }, { session });
        await sessions.deleteMany({ userId: { $in: accountIds(accountId) } }, { session });

        if (role === "operator" || currentRole === "operator") {
          await updateOperatorListing(client, accountId, role === "operator" && !suspended, session);
        }
        return "updated";
      }),
    );

    if (result === "unauthorized") {
      response.status(401).json({ message: "Your account access changed. Sign in again." });
      return;
    }
    if (result === "self") {
      response.status(409).json({ message: "Ask another Admin to change your own account." });
      return;
    }
    if (result === "missing") {
      response.status(404).json({ message: "Account not found." });
      return;
    }
    response.json({ changed: result === "updated" });
  });

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    return response.status(503).json({ message: "Account management is temporarily unavailable." });
  };
  router.use(handleError);
  return router;
}