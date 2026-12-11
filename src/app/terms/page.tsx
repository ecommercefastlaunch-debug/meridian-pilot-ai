import type { Metadata } from "next";
import { LEGAL_CONTACT, LegalPage } from "@/ui/legal";

export const metadata: Metadata = { title: "Terms of use · Ads Pilot" };

export default function Terms() {
  return (
    <LegalPage title="Terms of use">
      <p>These terms apply to everyone who signs in to Ads Pilot. By using it you agree to them.</p>

      <h2>Who can use it</h2>
      <p>Ads Pilot is a private tool. Accounts are given by invitation to people who work on the brands it manages. Keep your password to yourself and tell us if you think someone else used your account.</p>

      <h2>Your ads and accounts</h2>
      <ul>
        <li>You remain responsible for your ad accounts, Pages, creatives and offers, and for following Meta&rsquo;s advertising policies and the law where your ads run.</li>
        <li>Ads Pilot spends money only within the limits and approvals set up for each brand. Check what you approve: an approved ad, budget and schedule is sent to Meta as shown.</li>
        <li>Upload only creatives you have the right to use.</li>
      </ul>

      <h2>Connected services</h2>
      <p>Ads Pilot works through Meta, Google and other services under their own terms. If one of them changes, limits or stops access, some features may stop working until it is reconnected.</p>

      <h2>No guarantees</h2>
      <p>Ads Pilot is provided as is. Ad results, AI-drafted copy and reported numbers can be wrong or late; review them before acting on them. To the extent the law allows, the business that runs Ads Pilot is not liable for ad spend or lost profits.</p>

      <h2>Ending access</h2>
      <p>Access can be removed at any time, for example when someone no longer works on a brand. You can stop using Ads Pilot and disconnect Meta or Google whenever you want.</p>

      <h2>Contact</h2>
      <p>{LEGAL_CONTACT}</p>
    </LegalPage>
  );
}
