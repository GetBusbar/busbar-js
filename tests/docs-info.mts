import { createClient, createConfig } from "@hey-api/client-fetch";
import { getInfo } from "@busbar/busbar-admin";
import type { InfoView } from "@busbar/busbar-admin";

const client = createClient(createConfig({
  baseUrl: "http://localhost:8081",
  headers: { Authorization: "Bearer YOUR_ADMIN_TOKEN" },
}));

const { data, error } = await getInfo({ client });
if (error) throw error;

const info: InfoView = data;               // fully typed
console.log("busbar version:", info.version);   // -> "1.6.0"
