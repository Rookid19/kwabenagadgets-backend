import "dotenv/config";

function numberFrom(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(parsed) ? parsed : fallback;
}

const nodeEnv = process.env.NODE_ENV ?? "development";

export const config = {
  nodeEnv,
  isProduction: nodeEnv === "production",
  port: numberFrom(process.env.PORT, 4000),
  /** One or more admin origins, separated by commas. */
  corsOrigins: (process.env.CORS_ORIGIN ?? "http://localhost:8080,http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  session: {
    ttlHours: numberFrom(process.env.SESSION_TTL_HOURS, 12),
  },
  signIn: {
    maxFailures: numberFrom(process.env.SIGN_IN_MAX_FAILURES, 5),
    lockMinutes: numberFrom(process.env.SIGN_IN_LOCK_MINUTES, 15),
  },
  mysql: {
    host: process.env.MYSQL_HOST ?? "127.0.0.1",
    port: numberFrom(process.env.MYSQL_PORT, 3306),
    user: process.env.MYSQL_USER ?? "cidora",
    password: process.env.MYSQL_PASSWORD ?? "",
    // Tests never touch the live database.
    database:
      nodeEnv === "test"
        ? (process.env.MYSQL_TEST_DATABASE ?? "cidora_test")
        : (process.env.MYSQL_DATABASE ?? "cidora"),
  },
};
