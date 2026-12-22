import type { RequestHandler } from "express";
import type { createAuth } from "./auth.js";

export function requireRole(
  auth: ReturnType<typeof createAuth>,
  role: "user" | "operator",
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

    if (payload.role !== role) {
      response.status(403).json({
        message: role === "operator" ? "An Operator account is required." : "A Patient account is required.",
      });
      return;
    }

    response.locals.userId = payload.sub;
    next();
  };
}
