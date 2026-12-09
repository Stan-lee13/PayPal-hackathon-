import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const GET = route("GET /api/x402/:resource", { limit: ["x402-challenge", 120, 600] });
export const POST = route("POST /api/x402/:resource", { limit: ["x402-pay", 60, 600] });
