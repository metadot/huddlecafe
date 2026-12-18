# Operations guide

For current commands and settings, see the [server CLI](CLI.md),
[configuration](CONFIGURATION.md) and [error codes](TROUBLESHOOTING.md).
The links below open the last public version of this runbook before the move.

Operators with access to the private checkout can find the maintained guide
in `huddlecafe-devops/docs/OPERATIONS.md`.

- <a id="what-is-stored-where"></a>[What is stored where](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#what-is-stored-where)
- <a id="back-up-with-the-huddlecafe-command"></a>[Back up with the huddlecafe command](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#back-up-with-the-huddlecafe-command)
- <a id="when-a-backup-fails"></a>[When a backup fails](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#when-a-backup-fails)
- <a id="operator-site-backups"></a>[Operator site backups](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#operator-site-backups)
- <a id="restore-with-the-huddlecafe-command"></a>[Restore with the huddlecafe command](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#restore-with-the-huddlecafe-command)
- <a id="update-with-the-huddlecafe-command"></a>[Update with the huddlecafe command](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#update-with-the-huddlecafe-command)
- <a id="rotate-secrets"></a>[Rotate secrets](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#rotate-secrets)
- <a id="room-extras-turn-off-and-recover"></a>[Room extras: turn off and recover](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#room-extras-turn-off-and-recover)
- <a id="instance-settings"></a>[Instance settings](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#instance-settings)
- <a id="logs-and-status"></a>[Logs and status](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#logs-and-status)
- <a id="from-your-workstation"></a>Workstation setup moved to `huddlecafe-devops/README.md`.
- <a id="maintenance-page"></a>[Maintenance page](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#maintenance-page)
- <a id="mail"></a>[Mail](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#mail)
- <a id="what-the-install-said-about-mail"></a>[What the install said about mail](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#what-the-install-said-about-mail)
- <a id="no-magic-link-arrives"></a>[No magic link arrives](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#no-magic-link-arrives)
- <a id="diagnostics"></a>[Diagnostics](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#diagnostics)
- <a id="people-join-a-room-but-nobody-hears-or-sees-anyone"></a>[People join a room but nobody hears or sees anyone](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#people-join-a-room-but-nobody-hears-or-sees-anyone)
- <a id="the-browser-shows-a-certificate-error"></a>[The browser shows a certificate error](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#the-browser-shows-a-certificate-error)
- <a id="a-502-and-the-app-container-keeps-restarting"></a>[A 502, and the app container keeps restarting](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#a-502-and-the-app-container-keeps-restarting)
- <a id="failed-to-find-server-action-in-the-app-log"></a>["Failed to find Server Action" in the app log](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#failed-to-find-server-action-in-the-app-log)
- <a id="public-legal-and-contact-metadata"></a>[Public legal and contact metadata](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#public-legal-and-contact-metadata)
- <a id="full-workspace-owner-summaries"></a>[Full-workspace owner summaries](https://github.com/metadot/huddlecafe/blob/3b075bc5a5a585e2c72be167fb39e193e16624b5/docs/OPERATIONS.md#full-workspace-owner-summaries)
