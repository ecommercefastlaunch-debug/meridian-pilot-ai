import type { Metadata } from "next";
import { LEGAL_CONTACT, LegalPage } from "@/ui/legal";

export const metadata: Metadata = { title: "Privacy policy · Ads Pilot" };

export default function Privacy() {
  return (
    <LegalPage title="Privacy policy">
      <p>
        Ads Pilot is a private tool for planning, launching and reporting on Facebook and Instagram ads for the brands of the business that runs it. Accounts are created
        by invitation only. This page explains what Ads Pilot collects, why, where it is kept and how to have it removed.
      </p>

      <h2>What Ads Pilot collects</h2>
      <ul>
        <li><strong>Your Ads Pilot account:</strong> your name, email address, your role for each brand, and a hashed password. Signing in sets one session cookie. There are no advertising or analytics cookies.</li>
        <li><strong>Meta (Facebook and Instagram):</strong> when an owner connects Meta, Ads Pilot receives an access token and reads the ad accounts, Pages, pixels, campaigns and ad results that the permissions allow. With campaign management turned on, it creates and changes ads only after the approvals set up in Ads Pilot.</li>
        <li><strong>Google Drive:</strong> when an owner signs in with Google, Ads Pilot receives the account&rsquo;s email address and permission to use only the Drive files it creates itself or that you choose in Google&rsquo;s own file picker (the <code>drive.file</code> permission). It cannot see, list or change any other file in your Drive.</li>
        <li><strong>Creatives you upload:</strong> videos and images, their file names, and the frames, captions and transcripts made from them to prepare ads.</li>
        <li><strong>Sales data you import (optional):</strong> order or lead events, with each customer reduced to a one-way hashed key before it is stored.</li>
      </ul>

      <h2>How Google user data is used</h2>
      <p>Ads Pilot uses Google Drive access only to:</p>
      <ul>
        <li>save the creatives you upload into an &ldquo;Ads Pilot&rdquo; folder in your Drive;</li>
        <li>read those files, and files you pick yourself, so they can be checked, prepared and uploaded to Meta as your ads.</li>
      </ul>
      <p>
        Files are never made public and Drive links are never shared with anyone. Google user data is not sold, not used for advertising, not used to train AI models, and not
        read by people except when you ask for help with a specific file or when the law requires it.
      </p>
      <p>
        Ads Pilot&rsquo;s use and transfer of information received from Google APIs adheres to the{" "}
        <a className="text-steel underline underline-offset-2" href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noreferrer">Google API Services User Data Policy</a>, including the Limited Use requirements.
      </p>

      <h2>Who else processes data</h2>
      <ul>
        <li><strong>Meta</strong> receives the ads, creatives and settings you approve, because that is where the ads run.</li>
        <li><strong>Anthropic (Claude)</strong>, when AI drafting is turned on, receives a creative&rsquo;s file name, sampled frames, on-screen text and transcript, together with your offer details, to draft ad copy. No customer data and no access tokens are sent.</li>
        <li><strong>OpenAI</strong>, only if transcription is turned on, receives a video&rsquo;s audio to produce a transcript.</li>
        <li><strong>Hosting:</strong> Vercel (the website), Neon (the database), Amazon S3 (file storage) and a computer operated by the business that runs Ads Pilot, which does the background work.</li>
      </ul>

      <h2>Security</h2>
      <p>
        Access tokens for Meta and Google are encrypted before they are stored and are never shown in the browser or written to logs. Each brand&rsquo;s data is separated in
        the database, and every change Ads Pilot makes to your ads is recorded in an activity history.
      </p>

      <h2>How long data is kept</h2>
      <ul>
        <li>Ad results: about 25 months by default. Uploaded creatives: 12 months. Imported sales events: about 13 months. An owner can change these per brand.</li>
        <li>Disconnecting Meta deletes its token and the data obtained through it. Disconnecting Google asks Google to revoke the access and deletes the stored token; the files already in your Drive stay yours.</li>
        <li>The activity history is kept so that changes to ad spend remain accountable.</li>
      </ul>

      <h2>Your choices</h2>
      <ul>
        <li>Disconnect Meta or Google at any time under Connections in Ads Pilot.</li>
        <li>Remove Ads Pilot&rsquo;s access from your Google Account under Security → Third-party apps and services, or from Facebook under Settings → Business integrations.</li>
        <li>Ask for a copy of your data, a correction, or deletion of your account by writing to {LEGAL_CONTACT}.</li>
      </ul>

      <h2>Contact</h2>
      <p>Questions about this policy: {LEGAL_CONTACT}. If this policy changes, the date at the top changes too.</p>
    </LegalPage>
  );
}
