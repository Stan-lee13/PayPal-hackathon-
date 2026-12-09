import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = route("POST /api/concordium/payments/prepare", { limit: ["ccd-prepare", 120, 600] });
