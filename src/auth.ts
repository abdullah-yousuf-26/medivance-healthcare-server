import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import type { MongoClient } from "mongodb";
import { readAccountAccess } from "./account-access.js";
import { getDatabase } from "./db.js";

export function createAuth(mongoClient: MongoClient, clientOrigin: string) {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();

  if (!secret || secret.length < 32) {
    throw new Error("Set BETTER_AUTH_SECRET in the server .env file.");
  }

  const auth = betterAuth({
    appName: "MediVance Healthcare",
    baseURL: clientOrigin,
    secret,
    database: mongodbAdapter(getDatabase(mongoClient), { client: mongoClient }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
    },
    socialProviders: googleClientId && googleClientSecret
      ? { google: { clientId: googleClientId, clientSecret: googleClientSecret } }
      : {},
    account: {
      encryptOAuthTokens: true,
      accountLinking: { enabled: false },
    },
    session: {
      cookieCache: { enabled: false },
      additionalFields: {
        accessVersion: {
          type: "number",
          required: false,
          defaultValue: 0,
          input: false,
        },
      },
    },
    user: {
      additionalFields: {
        accountType: {
          type: ["patient", "operator"],
          required: false,
          returned: false,
          defaultValue: "patient",
        },
        role: {
          type: "string",
          defaultValue: "user",
          input: false,
        },
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const access = await readAccountAccess(mongoClient, session.userId);
            if (access?.suspended) {
              throw new APIError("FORBIDDEN", { message: "This account is suspended." });
            }
            return { data: { ...session, accessVersion: access?.version ?? 0 } };
          },
        },
      },
      user: {
        create: {
          before: async (user, context) => {
            const isOperator = context?.path === "/sign-up/email" && user.accountType === "operator";
            return {
              data: {
                ...user,
                accountType: isOperator ? "operator" : "patient",
                role: isOperator ? "operator" : "user",
              },
            };
          },
        },
      },
    },
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          issuer: clientOrigin,
          audience: "medivance-appointments",
          expirationTime: "5m",
          definePayload: ({ user, session }) => ({ role: user.role, accessVersion: session.accessVersion ?? 0 }),
        },
      }),
    ],
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (context.path !== "/sign-up/email") return;

        const image = context.body?.image;
        if (image) {
          const url = typeof image === "string" && image.length <= 512 ? URL.parse(image) : null;
          if (url?.protocol !== "https:" || url.username || url.password) {
            throw new APIError("BAD_REQUEST", { message: "Enter a valid HTTPS profile image URL." });
          }
        }

        const password = context.body?.password;
        if (typeof password !== "string" || !/\p{Lu}/u.test(password) || !/\p{Ll}/u.test(password)) {
          throw new APIError("BAD_REQUEST", {
            message: "Use a password with an uppercase and a lowercase letter.",
          });
        }
      }),
    },
  });

  return { ...auth, readAccountAccess: (id: string) => readAccountAccess(mongoClient, id) };
}