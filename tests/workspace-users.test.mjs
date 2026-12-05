import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

// The settings list is a client component with hooks, so the test calls it as a
// function with stubbed hooks and walks the element tree it returns, the way
// tests/chat-components.test.mjs does.
function loadComponent(relativePath, dependencies) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}

const element = (tag) => function TestElement({ children, ...props }) {
  return React.createElement(tag, props, children);
};

/** The string content of an element and everything under it. */
function textOf(tree) {
  if (Array.isArray(tree)) return tree.flatMap(textOf);
  if (typeof tree === "string") return [tree];
  if (!React.isValidElement(tree)) return [];
  return textOf(tree.props.children);
}

/**
 * Render the users list with a recording `setMemberTenancy`, and hand back the
 * `onValueChange` of the "Room of their own" radio group for a member.
 *
 * `useState` keeps its values and re-renders on a setter, so a dialog this
 * component opens from a handler is really open in the next tree.
 */
function usersList({ members, ...overrides } = {}) {
  const calls = { tenancy: [], role: [] };
  const pending = [];
  const refreshes = { count: 0 };
  const slots = [];
  let slot = 0;
  let tree = null;
  let render = () => {};
  // Radix renders a closed dialog as nothing. These stubs are walked, not
  // rendered, so the test reads `open` rather than looking for its words.
  const Dialog = ({ children }) => children;

  const dependencies = {
    react: {
      ...React,
      useState: (initial) => {
        const here = slot++;
        if (slots.length <= here) slots[here] = typeof initial === "function" ? initial() : initial;
        return [
          slots[here],
          (next) => {
            slots[here] = typeof next === "function" ? next(slots[here]) : next;
            render();
          },
        ];
      },
      useTransition: () => [false, (run) => pending.push(run())],
    },
    "next/navigation": { useRouter: () => ({ refresh: () => refreshes.count++, push: () => {} }) },
    "@/actions/workspaces": {
      removeWorkspaceMember: async () => ({ success: true }),
      updateWorkspaceMemberRole: async (...args) => { calls.role.push(args); return { success: true }; },
      setMemberTenancy: async (...args) => { calls.tenancy.push(args); return { success: true }; },
    },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/avatar": { Avatar: element("span"), AvatarFallback: element("span"), AvatarImage: () => null },
    "@/components/ui/card": {
      Card: element("div"), CardContent: element("div"), CardDescription: element("p"),
      CardHeader: element("div"), CardTitle: element("h2"),
    },
    "@/components/ui/dialog": {
      Dialog,
      DialogContent: element("div"), DialogDescription: element("p"), DialogFooter: element("div"),
      DialogHeader: element("div"), DialogTitle: element("h2"),
    },
    "@/components/ui/dropdown-menu": {
      DropdownMenu: element("div"), DropdownMenuContent: element("div"), DropdownMenuLabel: element("div"),
      DropdownMenuRadioGroup: element("div"), DropdownMenuRadioItem: element("div"),
      DropdownMenuTrigger: element("div"),
    },
    "@/components/workspace/invite-people": { InvitePeople: () => null },
    "lucide-react": new Proxy({}, { get: () => () => null }),
  };

  const { WorkspaceUsersContent } = loadComponent(
    "src/components/workspace/workspace-users-content.tsx",
    dependencies
  );
  render = () => {
    slot = 0;
    tree = WorkspaceUsersContent({
      workspaceId: "ws",
      inviteCode: "code",
      isOwner: true,
      canManage: true,
      currentUserId: "olivia",
      members,
      ...overrides,
    });
  };
  render();

  // The tenancy group is the radio group set to tenant or visitor; the role
  // group beside it is set to owner, admin or user.
  const groups = () =>
    nodes(tree).filter(
      (node) =>
        typeof node.props.onValueChange === "function" &&
        ["tenant", "visitor"].includes(node.props.value)
    );
  const dialog = (title) =>
    nodes(tree).find((node) => node.type === Dialog && textOf(node).includes(title));

  return {
    calls,
    refreshes,
    groups,
    settle: () => Promise.all(pending),
    chooseTenancy: (value) => groups()[0].props.onValueChange(value),
    tree: () => tree,
    /** Is the dialog whose heading reads `title` showing? */
    isDialogOpen: (title) => dialog(title)?.props.open === true,
    /** Press the one destructive button inside that dialog. */
    confirm: (title) =>
      nodes(dialog(title)).find(
        (node) => node.props.variant === "destructive" && typeof node.props.onClick === "function"
      ).props.onClick(),
  };
}

const sam = {
  id: "sam",
  email: "sam@example.com",
  name: "Sam",
  avatarUrl: null,
  role: "user",
  tenancy: "tenant",
  joinedAt: new Date("2026-01-01T00:00:00Z"),
};

// Value: protects=an admin can always give a member the room the list says they
// already have, which is how a tenant whose office went missing gets it back;
// fails_when=the control short-circuits on the tenancy it was rendered with, so
// the repair the server action was written for never leaves the browser;
// why_new=no test rendered this control; seam=setMemberTenancy
test("picking the room setting already shown still asks the server for it", async () => {
  const list = usersList({ members: [sam] });
  assert.equal(list.groups().length, 1, "Sam gets a tenancy control");
  assert.equal(list.groups()[0].props.value, "tenant");

  // The page was rendered before someone else deleted Sam's office, so it
  // still says "Has a room". Choosing it again is the only repair on offer.
  list.chooseTenancy("tenant");
  await list.settle();

  assert.deepEqual(list.calls.tenancy, [["ws", "sam", "tenant"]]);
  assert.equal(list.refreshes.count, 1, "and the list reloads with the truth");
});

// Value: protects=taking a room away asks first and then actually happens, so
// deleting an office and its chat is never one stray click and never a dead
// button either; fails_when=choosing "Visitor" reaches the server without the
// dialog, or the dialog's confirm stops sending; why_new=same control, other
// direction; seam=setMemberTenancy
test("taking a room away waits for the confirmation dialog, then goes through", async () => {
  const TITLE = "Take away their room";
  // Both directions: a stale list can wrongly say "Visitor" for someone who
  // still has a room, and that deletion needs the same confirmation.
  for (const tenancy of ["tenant", "visitor"]) {
    const list = usersList({ members: [{ ...sam, tenancy }] });
    assert.equal(list.isDialogOpen(TITLE), false, "nothing is asked before the choice");

    list.chooseTenancy("visitor");
    await list.settle();
    assert.deepEqual(list.calls.tenancy, [], `a ${tenancy} is asked first`);
    assert.equal(list.isDialogOpen(TITLE), true, `a ${tenancy} sees the dialog`);

    list.confirm(TITLE);
    await list.settle();
    assert.deepEqual(list.calls.tenancy, [["ws", "sam", "visitor"]], `a ${tenancy} loses the room`);
    assert.equal(list.refreshes.count, 1);
    assert.equal(list.isDialogOpen(TITLE), false, "and the dialog closes behind it");
  }
});

// Value: protects=owners and admins are shown as room holders without a control
// they cannot use; fails_when=the list offers to take away a room the CHECK
// will not let go; why_new=the branch is untested; seam=none
test("people who run the workspace get no tenancy control", () => {
  for (const role of ["owner", "admin"]) {
    const list = usersList({ members: [{ ...sam, id: "alex", name: "Alex", role }] });
    assert.deepEqual(list.groups(), [], `${role} has nothing to change`);
  }
});

// Value: protects=an admin can make a user an admin from the list, after a
// confirmation (they cannot undo it), and is offered nothing they are not
// allowed to do; fails_when=the role menu stays owner-only, an admin's menu
// offers Owner or shows on another admin's row, or one stray click promotes
// without asking; why_new=admins were asked to be able to promote users;
// seam=updateWorkspaceMemberRole; no_claim=the server's own check
// (tests/workspace-roles.test.mjs)
test("an admin can make a user an admin, and sees no other role choices", async () => {
  const abe = { ...sam, id: "abe", name: "Abe", email: "abe@example.com", role: "admin" };
  const list = usersList({ members: [sam, abe], isOwner: false, canManage: true, currentUserId: "alex" });
  const roleGroups = () => nodes(list.tree()).filter(
    (node) => typeof node.props.onValueChange === "function" && ["owner", "admin", "user"].includes(node.props.value)
  );
  assert.equal(roleGroups().length, 1, "only Sam, a user, has a role menu");
  const choices = nodes(roleGroups()[0]).map((node) => node.props.value).filter((value) => typeof value === "string");
  assert.ok(choices.includes("admin"), "Admin is offered");
  assert.ok(!choices.includes("owner"), "handing over ownership is not offered to an admin");

  // An admin cannot take this back (only the owner demotes an admin), so it
  // is asked first, like handing over ownership.
  const TITLE = "Make them an admin";
  roleGroups()[0].props.onValueChange("admin");
  await list.settle();
  assert.deepEqual(list.calls.role, [], "nothing changes before the admin confirms");
  assert.equal(list.isDialogOpen(TITLE), true, "the admin is asked first");

  const dialog = nodes(list.tree()).find((node) => node.props?.open === true && textOf(node).includes(TITLE));
  const confirm = nodes(dialog).find((node) => typeof node.props.onClick === "function" && textOf(node).join("").includes("Make admin"));
  confirm.props.onClick();
  await list.settle();
  assert.deepEqual(list.calls.role, [["ws", "sam", "admin"]]);
});

// Added by a coverage audit.
// Value: protects=the owner can still change anyone else's role from the list (Owner, Admin, User) and gets no
// menu on their own row; fails_when=the shared role-choice helper drops a role from the owner's menu, gives the
// owner the admin's users-only menu, or puts a menu on the owner's row; why_new=only the admin's menu was tested
// once the choices became a computed list; seam=updateWorkspaceMemberRole; no_claim=the transfer dialog or server
test("the owner gets every role on everyone else's row, and no menu on their own", async () => {
  const olivia = { ...sam, id: "olivia", name: "Olivia", email: "olivia@example.com", role: "owner" };
  const abe = { ...sam, id: "abe", name: "Abe", email: "abe@example.com", role: "admin" };
  const list = usersList({ members: [olivia, sam, abe] });
  const roleGroups = () => nodes(list.tree()).filter(
    (node) => typeof node.props.onValueChange === "function" && ["owner", "admin", "user"].includes(node.props.value)
  );
  assert.deepEqual(roleGroups().map((group) => group.props.value), ["user", "admin"], "Sam and Abe have menus; Olivia's own row does not");
  for (const group of roleGroups()) {
    // The group itself carries the current role; its items are the choices.
    const choices = nodes(group).slice(1).map((node) => node.props.value).filter((value) => typeof value === "string");
    assert.deepEqual(choices, ["owner", "admin", "user"], `every role is offered on a ${group.props.value}'s row`);
  }

  // The owner is the one who can demote an admin.
  roleGroups()[1].props.onValueChange("user");
  await list.settle();
  assert.deepEqual(list.calls.role, [["ws", "abe", "user"]]);
});
