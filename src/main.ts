import { serve } from "./server.js";
const { app, origin } = await serve("data", Number(process.env.PORT ?? 4310));
console.log("Formrunner: " + origin);
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void app.close());
