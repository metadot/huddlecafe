import { z } from "zod";

export const MEETING_TITLE_MAX = 120;
export const meetingTitle = z.string().trim().min(1).max(MEETING_TITLE_MAX).regex(/^[^\r\n]+$/);
