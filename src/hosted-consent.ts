import { escapeHtml as e } from "./hosted-pages.js";
import { DNS_SCOPE, MAIL_SCOPE, DEPLOY_SCOPE, HEALTH_SCOPE } from "./hosted-resources.js";

export interface Selection {
  account: number;
  domains: string[];
  manage: boolean;
  enrol: boolean;
  values: Record<string, string>;
}
export function resourceFields(scopes: string[], selection?: Selection) {
  const health = scopes.includes(HEALTH_SCOPE),
    dns = scopes.includes(DNS_SCOPE),
    mail = scopes.includes(MAIL_SCOPE),
    deploy = scopes.includes(DEPLOY_SCOPE),
    manage = dns || mail || deploy;
  if (!health && !manage) return "";
  const inspect = selection && !selection.manage;
  const value = (field: string) => ' value="' + e(selection?.values[field] ?? "") + '"';
  const choices =
    selection?.domains.map((d) => '<option value="' + e(d) + '">' + e(d) + "</option>").join("") ??
    "";
  return [
    '<fieldset class="write-consent access-mode"><legend>Choose what this connection can do</legend>',
    '<label><input type="radio" name="enable_resources" value="list"' +
      (manage || selection ? "" : " checked") +
      ">List services</label><small>See this account and its products.</small>",
    health
      ? '<label><input type="radio" name="enable_resources" value="inspect"' +
        (inspect ? " checked" : "") +
        ">Inspect a domain</label><small>Check mail routing, websites or S3 backups. No write tools or change plans.</small>"
      : "",
    manage
      ? '<label><input type="radio" name="enable_resources" value="yes"' +
        (inspect ? "" : " checked") +
        ">Prepare changes</label><small>Review the exact change before anything runs. You can also include read-only checks below.</small>"
      : "",
    "</fieldset>",
    health
      ? '<fieldset class="write-consent inspection-fields"><legend>Read-only checks</legend>' +
        (choices
          ? '<label for="audit-domain">Domain for DNS and email checks</label><select name="audit_domain" id="audit-domain"><option value="">Choose a domain</option>' +
            choices +
            "</select>"
          : "") +
        '<label for="audit-zones">' +
        (choices ? "Other domains (optional)" : "Domain for DNS and email checks") +
        "</label>" +
        '<input name="audit_zones"' +
        value("audit_zones") +
        ' id="audit-zones" list="owned-domains" ' +
        (choices ? "" : 'placeholder="example.com" ') +
        'autocomplete="off" maxlength="5200">' +
        '<datalist id="owned-domains">' +
        choices +
        "</datalist>" +
        (selection
          ? "<small>" +
            (selection.domains.length
              ? "Only the names you select or enter will be checked."
              : "No domains found for that account. Check your token permissions.") +
            "</small>"
          : "") +
        '<button class="secondary" name="decision" value="domains">' +
        (choices ? "Refresh domain list" : "Show domains for this account") +
        "</button>" +
        "<details" +
        (selection?.values.audit_sites || selection?.values.audit_buckets ? " open" : "") +
        '><summary>Check a website or a backup bucket</summary><label for="audit-sites">Web Hosting site names</label><input name="audit_sites"' +
        value("audit_sites") +
        ' id="audit-sites" maxlength="5200" placeholder="www.example.com" autocomplete="off">' +
        '<label for="audit-buckets">Public Cloud S3 bucket names</label><input name="audit_buckets"' +
        value("audit_buckets") +
        ' id="audit-buckets" maxlength="1400" placeholder="nightly-backups" autocomplete="off"></details>' +
        "<small>Separate names with commas. Only the selected resources can be checked. No email, file or backup contents are shared.</small></fieldset>"
      : "",
    manage
      ? '<fieldset class="write-consent managed-fields"><legend>Resources your AI can manage</legend>' +
        (dns
          ? '<label for="dns-zones">Domains for DNS management</label><input id="dns-zones" name="dns_zones"' +
            value("dns_zones") +
            ' list="owned-domains" placeholder="example.com" maxlength="5200" autocomplete="off"><small>Inspect, create, edit and delete records in these domains. Separate names with commas.</small>'
          : "") +
        (mail
          ? '<label for="mailboxes">Existing mailbox addresses</label><input id="mailboxes" name="mailbox_addresses"' +
            value("mailbox_addresses") +
            ' placeholder="support@example.com" maxlength="5200" autocomplete="off"><small>Manage aliases and forwarding for these mailboxes. This does not grant message access.</small>'
          : "") +
        (deploy
          ? '<label><input type="checkbox" name="deployment_enrollment" value="yes"' +
            (selection && !selection.enrol ? "" : " checked") +
            ">Allow deployment on runners I pair and approve in this browser</label><small>No server access exists until you pair your own runner and review its app permissions.</small>"
          : "") +
        "</fieldset>"
      : "",
  ].join("");
}
