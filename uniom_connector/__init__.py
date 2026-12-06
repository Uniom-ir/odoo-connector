# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
from . import controllers
from . import models
from . import wizards


def _grant_installer_access(env):
    """Let the installer (and the admin account) open the app.

    Menus and records are gated by the Uniom groups, and Odoo does not add
    the installing user to custom groups — without this the module installs
    but stays invisible until someone grants the group by hand.
    """
    group = env.ref("uniom_connector.group_uniom_manager", raise_if_not_found=False)
    if not group:
        return
    admin = env.ref("base.user_admin", raise_if_not_found=False)
    ids = {env.uid}
    if admin:
        ids.add(admin.id)
    users = env["res.users"].browse(sorted(ids)).exists()
    field = "group_ids" if "group_ids" in env["res.users"]._fields else "groups_id"
    for user in users:
        if not user.has_group("uniom_connector.group_uniom_user"):
            user.sudo().write({field: [(4, group.id)]})


def post_init_hook(env):
    """Grant the installing user access to the new app.

    Templates are intentionally not shipped: users create them in the
    Templates menu, so nothing has to be linked after languages load.
    """
    _grant_installer_access(env)
