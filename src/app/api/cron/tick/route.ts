import { NextResponse } from "next/server";

// Scheduling moved to the daily cycle (Duet). Nothing calls this route any more.
const gone = () => NextResponse.json({ error: "Scheduling moved to the daily cycle (Duet)." }, { status: 410 });

export const GET = gone;
export const POST = gone;
