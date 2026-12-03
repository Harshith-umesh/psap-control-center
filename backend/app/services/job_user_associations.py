"""Map external owner aliases to Control Center users, without granting authority."""

from collections import defaultdict

from sqlalchemy import select

from app.core.config import settings
from app.models.account_connection import AccountConnection
from app.models.user import User
from app.models.user_identity import UserIdentity


def owner_aliases(connection: AccountConnection) -> set[str]:
    if connection.provider == "github":
        username = connection.username.lower()
        return {username, f"@{username}", f"github:{username}", f"https://github.com/{username}"}
    if connection.provider == "slack":
        member, workspace = connection.account_id.lower(), connection.workspace_id.lower()
        aliases = {f"slack:{workspace}:{member}", f"{workspace}:{member}"}
        # Bare IDs cannot identify a workspace unless the deployment specifies
        # which workspace its external job producer uses.
        if workspace and workspace == settings.JOB_OWNER_SLACK_WORKSPACE.lower().strip():
            aliases |= {member, f"<@{member}>"}
        return aliases
    return set()


class AccountDirectory:
    def __init__(self, connections, names=None, google_emails=None):
        self.names = dict(names or {})
        self.google_emails = dict(google_emails or {})
        candidates = defaultdict(list)
        for connection in connections:
            self.names.setdefault(connection.subject, connection.user_name)
            for alias in owner_aliases(connection):
                candidates[alias].append(connection)
        # Renamed/reassigned GitHub handles can collide even though stable
        # provider IDs are unique. Do not assign ambiguous owner strings.
        self.owners = {
            alias: matches[0] for alias, matches in candidates.items()
            if len({item.subject for item in matches}) == 1
        }
        # Verified SSO emails are another exact owner key, independent of
        # whether the job was launched from Control Center or Forge.
        self.email_subjects = {email.lower(): subject for subject, email in self.google_emails.items()}

    def aliases_for(self, subject: str) -> list[str]:
        return [alias for alias, item in self.owners.items() if item.subject == subject] + [
            email for email, owner_subject in self.email_subjects.items() if owner_subject == subject
        ]

    def association(self, *, owner: str, requester_subject: str = "",
                    requester_name: str = "", viewer: dict) -> dict | None:
        if requester_subject:
            is_you = requester_subject == viewer["subject"]
            return {
                "display_name": self.names.get(requester_subject) or (self._viewer_name(viewer) if is_you else requester_name) or owner,
                "provider": "control-center", "match_source": "requester", "is_current_user": is_you,
            }
        connection = self.owners.get((owner or "").strip().lower())
        email_subject = self.email_subjects.get((owner or "").strip().lower())
        if email_subject:
            return {"display_name": self.names[email_subject], "provider": "control-center",
                    "match_source": "owner", "is_current_user": email_subject == viewer["subject"]}
        if connection is None:
            return None
        is_you = connection.subject == viewer["subject"]
        return {
            # Deliberately use the CC user name, never the GitHub/Slack profile
            # name or handle. OAuth identities are matching keys only.
            "display_name": self.names.get(connection.subject) or (self._viewer_name(viewer) if is_you else connection.user_name),
            "provider": connection.provider, "match_source": "owner", "is_current_user": is_you,
        }

    @staticmethod
    def _viewer_name(viewer: dict) -> str:
        return str(viewer.get("name") or viewer.get("email") or viewer["username"])

    def matches(self, subject: str, owner: str, requester_subject: str = "") -> bool:
        if requester_subject:
            return requester_subject == subject
        connection = self.owners.get((owner or "").strip().lower())
        return (connection is not None and connection.subject == subject) or self.email_subjects.get((owner or "").strip().lower()) == subject


async def load_directory(session, viewer=None) -> AccountDirectory:
    connections = (await session.scalars(select(AccountConnection))).all()
    profiles = (await session.execute(select(UserIdentity.subject, User.full_name, User.username, User.email)
                                     .join(User, User.id == UserIdentity.user_id))).all()
    names = {subject: (full_name or "").strip() or username for subject, full_name, username, _ in profiles}
    emails = {subject: email for subject, _, _, email in profiles if subject.startswith("google:")}
    # Local accounts remain useful for development. They never take their
    # display name from a linked GitHub or Slack profile.
    local_names = [item.subject.removeprefix("local:") for item in connections if item.subject.startswith("local:")]
    if viewer and viewer["subject"].startswith("local:"):
        local_names.append(viewer["username"])
    if local_names:
        users = (await session.scalars(select(User).where(User.username.in_(local_names)))).all()
        names.update({f"local:{user.username}": (user.full_name or "").strip() or user.username for user in users})
    if viewer:
        names.setdefault(viewer["subject"], AccountDirectory._viewer_name(viewer))
    return AccountDirectory(connections, names, emails)
