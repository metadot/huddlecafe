/** Safe, role-filtered presentation state; never an authorization token. */
export type MemberWorkspaceState = {
  id: string;
  readerId: string;
  name: string;
  slug: string;
  theme: string;
  role: "owner" | "admin" | "user";
  status: "open" | "closed" | "suspended";
  reason: string | null;
  contact: string | null;
  notice: { text: string; link_url: string | null; link_label: string } | null;
  settingsLinkLabel: string | null;
};
