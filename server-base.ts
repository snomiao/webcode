import { normalizeBase } from "./repo-route";
export { normalizeBase } from "./repo-route";

export const appBase = normalizeBase(process.env.WEBCODE_BASE_PATH ?? "/webcode/");
