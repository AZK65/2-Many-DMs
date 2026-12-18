// Only call these formatters for structured platform events. People can post
// identical text themselves and still need a normal, replyable message.
export function membershipBody(
  action: "add" | "remove" | "join" | "leave",
  actor: string | undefined, ids: string[], name: (id: string) => string | undefined,
) {
  const members = [...new Set(ids.filter(Boolean))];
  const self = members.length === 1 && members[0] === actor;
  const names = members.map(name);
  const targets = names.length && names.every(Boolean) ? names.join(", ")
    : members.length > 1 ? `${members.length} members` : "a member";
  const subject = actor && name(actor) || "A member";
  if (action === "join" || action === "leave" || self) {
    const who = members.length ? (targets === "a member" ? "A member" : targets) : subject;
    return `${who} ${action === "join" || action === "add" ? "joined" : "left"} the group.`;
  }
  const object = targets === "You" ? "you" : targets;
  return action === "add" ? `${subject} added ${object} to the group.` : `${subject} removed ${object} from the group.`;
}

export function xMembershipBody(event: { participants?: { user_id: string }[]; sender_id?: string },
  leave: boolean, name: (id: string) => string | undefined) {
  const ids = event.participants?.map(p => p.user_id) || [];
  if (!ids.length) return;
  return membershipBody(leave ? "leave" : event.sender_id ? "add" : "join", event.sender_id, ids, name);
}
