import { NextResponse } from "next/server";
import { handleDataDeletion } from "@/server/meta-oauth";
import { errorResponse } from "@/server/http";

export async function POST(req: Request) {
  try {
    const form = await req.formData();
    return NextResponse.json(await handleDataDeletion(String(form.get("signed_request") ?? "")));
  } catch (e) {
    return errorResponse(e, "meta.data_deletion");
  }
}
