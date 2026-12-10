import { NextResponse } from "next/server";
import { handleDeauthorize } from "@/server/meta-oauth";
import { errorResponse } from "@/server/http";

export async function POST(req: Request) {
  try {
    const form = await req.formData();
    await handleDeauthorize(String(form.get("signed_request") ?? ""));
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e, "meta.deauthorize");
  }
}
