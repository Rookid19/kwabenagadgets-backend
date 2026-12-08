import type { ErrorRequestHandler, RequestHandler } from "express";
import { config } from "../config.js";
import { HttpError } from "../lib/errors.js";

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ ok: false, message: "Not found" });
};

type MysqlError = Error & { code?: string; errno?: number };

export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof HttpError) {
    res.status(error.status).json({
      ok: false,
      message: error.message,
      ...(error.issues ? { issues: error.issues } : {}),
      ...(error.code ? { code: error.code } : {}),
    });
    return;
  }
  // Body that is not valid JSON, or too large.
  if (error && typeof error === "object" && "type" in error) {
    const type = String((error as { type: unknown }).type);
    if (type === "entity.parse.failed") {
      res
        .status(400)
        .json({ ok: false, message: "The request body is not valid JSON." });
      return;
    }
    if (type === "entity.too.large") {
      res
        .status(413)
        .json({ ok: false, message: "The request body is too large." });
      return;
    }
  }
  const mysql = error as MysqlError;
  if (mysql?.code === "ER_DUP_ENTRY") {
    res.status(409).json({ ok: false, message: "That already exists." });
    return;
  }
  if (
    mysql?.code === "ER_NO_REFERENCED_ROW_2" ||
    mysql?.code === "ER_ROW_IS_REFERENCED_2"
  ) {
    res
      .status(409)
      .json({ ok: false, message: "That record is linked to something else." });
    return;
  }
  if (config.nodeEnv !== "test") console.error(error);
  res.status(500).json({
    ok: false,
    message: "Something went wrong on our side. Try again.",
  });
};
