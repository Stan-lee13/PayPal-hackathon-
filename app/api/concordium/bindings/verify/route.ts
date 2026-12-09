import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export const POST = route("POST /api/concordium/bindings/verify", { limit: ["ccd-bind-verify", 30, 600] });
