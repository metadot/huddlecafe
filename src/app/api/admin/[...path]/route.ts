import { handleAdminRequest } from "@/lib/admin-api/handler";

export const runtime = "nodejs";
export async function GET(request: Request) { return handleAdminRequest(request); }
export async function HEAD(request: Request) { return handleAdminRequest(request); }
export async function POST(request: Request) { return handleAdminRequest(request); }
export async function PUT(request: Request) { return handleAdminRequest(request); }
export async function PATCH(request: Request) { return handleAdminRequest(request); }
export async function DELETE(request: Request) { return handleAdminRequest(request); }
export async function OPTIONS(request: Request) { return handleAdminRequest(request); }
