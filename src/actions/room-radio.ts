"use server";

import { getCurrentSession } from "@/lib/auth";
import type { Caller, Change } from "@/lib/room-radio/catalog";
import { roomRadio } from "@/lib/room-radio/server";

export async function changeRoomRadio(caller: Caller, change: Change) {
  return roomRadio(await getCurrentSession(), caller, change);
}
