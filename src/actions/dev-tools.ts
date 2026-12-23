"use server";

// Behind the development tools page (/dev). Only that page imports this file,
// so a build carries neither the action nor the seed.
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { seedFakePeople, type FakePeopleResult } from "@/lib/db/fake-people-seed";

export async function createFakePeople(): Promise<{ success: true; data: FakePeopleResult } | { success: false; error: string }> {
  if (process.env.NODE_ENV !== "development") {
    return { success: false, error: "Development tools are only available in development." };
  }
  const user = await getCurrentUser();
  if (!user) return { success: false, error: "Your session expired. Sign in again." };
  try {
    return { success: true, data: seedFakePeople(db, { count: 50, viewerId: user.id }) };
  } catch (error) {
    console.error("Failed to create the test users:", error);
    // A developer is reading: the real reason beats a polite one.
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}
