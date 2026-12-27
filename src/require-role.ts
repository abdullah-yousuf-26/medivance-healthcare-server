import type { RequestHandler } from "express";
import type { createAuth } from "./auth.js";

const roleNames = { user: "Patient", operator: "Operator", admin: "Admin" } as const;

export function requireRole(
  auth: ReturnType<typeof createAuth>,
  role?: keyof typeof roleNames,
): RequestHandler {
  return async (request, response, next) => {
    response.set("Cache-Control", "private, no-store");
    const token = request.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];

    if (!token) {
      response.status(401).json({ message: "Log in to continue." });
      return;
    }

    const { payload } = await auth.api.verifyJWT({ body: { token } });

    if (!payload?.sub) {
      response.status(401).json({ message: "Your session has expired. Log in again." });
      return;
    }

    const access = await auth.readAccountAccess(payload.sub);
    if (!access || access.suspended) {
      response.status(403).json({ message: "This account is suspended or unavailable." });
      return;
    }
    if (payload.role !== access.role || (payload.accessVersion ?? 0) !== access.version) {
      response.status(401).json({ message: "Your account access changed. Sign in again." });
      return;
    }

    if (role && access.role !== role) {
      response.status(403).json({ message: `This page requires an account with the ${roleNames[role]} role.` });
      return;
    }

    response.locals.userId = payload.sub;
    response.locals.accessVersion = access.version;
    next();
  };
}
