import Link from "next/link";
import { getDb, bookingSettings, platformSettings, appointments, siteSettings, themes, media as mediaTable, eq, desc, and, appointmentStatus } from "@platform/db";
import { loadSite } from "@/lib/site";
import { saveBooking, setAppointmentStatus } from "@/lib/actions/content";
import { PageHeader, Card, Input, Textarea, Checkbox, Empty } from "@/components/ui";
import { SubmitButton } from "@/components/ConfirmButton";
import { BookingFieldsEditor } from "@/components/BookingFieldsEditor";
import { MediaPicker } from "@/components/MediaPicker";
import { DisabledDatesEditor } from "@/components/DisabledDatesEditor";

const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const TABS = [["appointments", "Appointments"], ["availability", "Availability"], ["appearance", "Appearance & logo"], ["vehicle-api", "Vehicle API (Global)"], ["notifications", "Notifications"], ["templates", "Email & SMS templates"], ["fields", "Extra fields"]] as const;
const pill: Record<string, string> = { NEW: "bg-indigo-50 text-indigo-700", CONFIRMED: "bg-emerald-50 text-emerald-700", COMPLETED: "bg-slate-100 text-slate-600", CANCELLED: "bg-rose-50 text-rose-700" };
const TOKENS = "{{business_name}}, {{business_phone}}, {{business_email}}, {{business_address}}, {{business_hours}}, {{logo_url}}, {{customer_name}}, {{customer_phone}}, {{customer_email}}, {{vehicle}}, {{date}}, {{time}}, {{dropoff}}, {{message}}";

export default async function BookingPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ status?: string; tab?: string }> }) {
  const { id } = await params;
  const { status, tab: requestedTab } = await searchParams;
  const { user } = await loadSite(id, "EDITOR");
  const tab = TABS.some(([key]) => key === requestedTab) ? requestedTab! : "appointments";
  const db = getDb();
  const [[b], [settings], [theme], [globalSettings]] = await Promise.all([
    db.select().from(bookingSettings).where(eq(bookingSettings.siteId, id)),
    db.select().from(siteSettings).where(eq(siteSettings.siteId, id)),
    db.select().from(themes).where(eq(themes.siteId, id)),
    db.select({ vehicleApi: platformSettings.vehicleApi }).from(platformSettings).where(eq(platformSettings.id, "global")),
  ]);
  const filter = appointmentStatus.find((value) => value === status);
  const appts = tab === "appointments" ? await db.select().from(appointments).where(filter ? and(eq(appointments.siteId, id), eq(appointments.status, filter)) : eq(appointments.siteId, id)).orderBy(desc(appointments.createdAt)).limit(100) : [];
  const appearance = b?.appearance ?? {};
  const vehicleApi = globalSettings?.vehicleApi;
  const plateApiConfigured = Boolean(vehicleApi?.plateToVinToken?.trim());
  const carApiConfigured = Boolean(vehicleApi?.carApiToken?.trim() && vehicleApi?.carApiSecret?.trim());
  const canManageGlobalSettings = user.globalRole === "SUPER_ADMIN";
  const assets = await db.select({ id: mediaTable.id, url: mediaTable.url, alt: mediaTable.alt, width: mediaTable.width, height: mediaTable.height }).from(mediaTable).where(eq(mediaTable.siteId, id)).orderBy(desc(mediaTable.createdAt));
  const publicOrigin = (process.env.SITES_APP_URL || "http://localhost:3000").replace(/\/$/, "");

  return <>
    <PageHeader title="Booking & appointments" description="Manage this website’s booking form, availability, branding, recipients, and message templates, with shared vehicle lookup across every website." />
    <nav className="mb-6 flex flex-wrap gap-2 border-b border-slate-200 pb-3" aria-label="Booking settings">{TABS.map(([key, label]) => <Link key={key} href={`/sites/${id}/booking?tab=${key}`} className={`rounded-md px-3 py-2 text-sm font-semibold ${tab === key ? "bg-indigo-50 text-[var(--color-brand)]" : "text-slate-600 hover:bg-slate-100"}`}>{label}</Link>)}</nav>

    {tab === "appointments" && <Card title="Appointment requests" actions={<form className="flex gap-2"><input type="hidden" name="tab" value="appointments" /><select name="status" defaultValue={status ?? ""} className="input"><option value="">All</option>{appointmentStatus.map((value) => <option key={value}>{value}</option>)}</select><button className="btn btn-secondary">Filter</button></form>}>
      {appts.length === 0 ? <Empty>No requests yet.</Empty> : <div className="overflow-x-auto"><table className="table"><thead><tr><th>Received</th><th>Customer</th><th>Vehicle</th><th>Requested</th><th>Issue</th><th>Status</th></tr></thead><tbody>{appts.map((appointment) => {
        const vehicle = appointment.vehicle;
        return <tr key={appointment.id}><td className="whitespace-nowrap text-slate-500">{new Date(appointment.createdAt).toLocaleString()}</td><td><div className="font-semibold">{appointment.customerName}</div><div className="text-xs text-slate-500">{appointment.phone}{appointment.email && ` · ${appointment.email}`} · prefers {appointment.contactPref}</div></td><td className="text-xs">{vehicle.plate ? `${vehicle.plate} (${vehicle.state})` : [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(" ")}{vehicle.vin && <div className="text-slate-500">VIN {vehicle.vin}</div>}</td><td className="whitespace-nowrap text-xs">{appointment.preferredDate ?? "Any"}<div className="text-slate-500">{appointment.slot} · {appointment.dropOff === "wait" ? "waiting" : "drop-off"}</div></td><td className="max-w-xs text-xs text-slate-600">{appointment.issue}{appointment.extraFields && Object.keys(appointment.extraFields).length > 0 && <details className="mt-2"><summary className="cursor-pointer text-indigo-700">Extra answers</summary><div className="whitespace-pre-wrap">{Object.entries(appointment.extraFields).map(([key, value]) => `${key}: ${String(value)}`).join("\n")}</div></details>}</td><td><form action={setAppointmentStatus} className="flex items-center gap-1"><input type="hidden" name="siteId" value={id} /><input type="hidden" name="appointmentId" value={appointment.id} /><span className={`rounded px-2 py-0.5 text-xs font-semibold ${pill[appointment.status]}`}>{appointment.status}</span><select name="status" defaultValue={appointment.status} className="input !w-auto !py-1 text-xs">{appointmentStatus.map((value) => <option key={value}>{value}</option>)}</select><SubmitButton className="btn btn-secondary btn-sm">Set</SubmitButton></form></td></tr>;
      })}</tbody></table></div>}
    </Card>}

    {tab === "availability" && <Card title="Availability" description="Used by both the landing-page form and /make-an-appointment/."><form action={saveBooking} className="grid gap-4 sm:grid-cols-3"><input type="hidden" name="siteId" value={id} /><input type="hidden" name="section" value="availability" /><div className="sm:col-span-3"><Checkbox label="Online booking enabled" name="enabled" defaultChecked={b?.enabled ?? true} /></div><Input label="First slot" name="openTime" type="time" defaultValue={b?.openTime ?? "07:30"} /><Input label="Last slot" name="closeTime" type="time" defaultValue={b?.closeTime ?? "17:00"} /><Input label="Slot length (minutes)" name="slotMinutes" type="number" defaultValue={b?.slotMinutes ?? 30} /><Input label="Earliest booking (available days from today)" name="leadDays" type="number" defaultValue={b?.leadDays ?? 0} /><fieldset className="sm:col-span-2"><legend className="label">Closed weekdays</legend><div className="flex flex-wrap gap-3 text-sm">{DAY.map((day, index) => <label key={day} className="flex items-center gap-1.5"><input type="checkbox" name={`closed_${index}`} defaultChecked={(b?.closedDays ?? [0, 6]).includes(index)} />{day}</label>)}</div></fieldset><DisabledDatesEditor initial={b?.disabledDates ?? []} /><div className="sm:col-span-3"><SubmitButton>Save availability</SubmitButton></div></form></Card>}

    {tab === "appearance" && <Card title="Form appearance & logo" description="Icons are built in once and inherit the accent color automatically."><form action={saveBooking} className="grid gap-4 sm:grid-cols-3"><input type="hidden" name="siteId" value={id} /><input type="hidden" name="section" value="appearance" /><p className="help sm:col-span-3">Manage booking form colours in <Link className="font-semibold underline" href={`/sites/${id}/branding`}>Branding</Link>.</p><MediaPicker siteId={id} name="logoUrl" label="Booking logo" value={appearance.logoUrl ?? theme?.logoUrl ?? ""} assets={assets} publicOrigin={publicOrigin} maxWidth={800} className="sm:col-span-3" /><Input label="Landing form heading" name="landingHeading" defaultValue={appearance.landingHeading ?? "Book Your Service"} /><Input className="sm:col-span-2" label="Appointment page heading" name="appointmentHeading" defaultValue={appearance.appointmentHeading ?? "Schedule Your Service Online"} /><div className="sm:col-span-3"><SubmitButton>Save appearance</SubmitButton></div></form></Card>}

    {tab === "vehicle-api" && <Card title="Global vehicle lookup API" description="One shared credential set powers vehicle lookup on every current and future website. Secrets are used only by server-side booking routes and are never included in a public page.">
      <div className="flex flex-wrap gap-2">
        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${plateApiConfigured ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>PlateToVIN: {plateApiConfigured ? "Configured globally" : "Not configured"}</span>
        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${carApiConfigured ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>CarAPI: {carApiConfigured ? "Configured globally" : "Not configured"}</span>
      </div>
      {canManageGlobalSettings ? <form action={saveBooking} className="mt-5 grid gap-5 sm:grid-cols-2">
        <input type="hidden" name="siteId" value={id} />
        <input type="hidden" name="section" value="vehicle-api" />
        <Input className="sm:col-span-2" label="PlateToVIN authorization token" name="plateToVinToken" type="password" autoComplete="new-password" required={!plateApiConfigured} maxLength={4096} placeholder={plateApiConfigured ? "Configured globally — leave blank to keep the current token" : "Enter PlateToVIN token"} help="Used to convert a license plate and state into a VIN." />
        <Input label="CarAPI API token" name="carApiToken" type="password" autoComplete="new-password" required={!carApiConfigured} maxLength={4096} placeholder={carApiConfigured ? "Configured globally — leave blank to keep" : "Enter CarAPI token"} />
        <Input label="CarAPI API secret" name="carApiSecret" type="password" autoComplete="new-password" required={!carApiConfigured} maxLength={4096} placeholder={carApiConfigured ? "Configured globally — leave blank to keep" : "Enter CarAPI secret"} />
        <div className="grid gap-2 sm:col-span-2"><Checkbox label="Remove the global PlateToVIN token" name="clearPlateToVinToken" /><Checkbox label="Remove the global CarAPI token and secret" name="clearCarApiCredentials" /></div>
        <p className="help sm:col-span-2">Changes here take effect for all websites. Blank fields preserve the shared credentials. CarAPI powers the Year, Make, and Model dropdowns and decodes the VIN returned by PlateToVIN.</p>
        <div className="sm:col-span-2"><SubmitButton>Save global vehicle API</SubmitButton></div>
      </form> : <p className="mt-5 rounded-lg bg-slate-50 p-4 text-sm text-slate-600">Only a platform administrator can change these global credentials.</p>}
    </Card>}

    {tab === "notifications" && <Card title="Recipients & confirmation" description="Configure email routing for new appointment notifications. Cc and Bcc apply only to the internal shop notification.">
      <form action={saveBooking} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="siteId" value={id} />
        <input type="hidden" name="section" value="notifications" />
        <Textarea label="To" name="notifyEmails" defaultValue={(b?.notifyEmails ?? []).join("\n")} rows={4} help="Internal recipients, one email address per line." />
        <Input label="From" name="notifyFromEmail" type="email" defaultValue={b?.notifyFromEmail ?? ""} placeholder={process.env.NOTIFY_FROM_EMAIL || "bookings@yourdomain.com"} help="Must be a sender verified by your email provider. Leave blank to use NOTIFY_FROM_EMAIL." />
        <Textarea label="Cc" name="notifyCcEmails" defaultValue={(b?.notifyCcEmails ?? []).join("\n")} rows={4} help="One email address per line." />
        <Textarea label="Bcc" name="notifyBccEmails" defaultValue={(b?.notifyBccEmails ?? []).join("\n")} rows={4} help="One email address per line. Hidden from other recipients." />
        <Input className="sm:col-span-2" label="Reply-To (used when replying or choosing Reply all)" name="notifyReplyToEmail" type="email" defaultValue={b?.notifyReplyToEmail ?? ""} placeholder={settings?.email ?? "service@yourdomain.com"} help="Leave blank to reply to the customer on shop notifications and the business email on customer confirmations." />
        <Textarea label="Notify by SMS" name="notifySms" defaultValue={(b?.notifySms ?? []).join("\n")} rows={5} help="One E.164 number per line, for example +15073763095." />
        <Textarea label="On-screen confirmation" name="confirmationMessage" defaultValue={b?.confirmationMessage ?? "Thanks! We'll be in touch shortly to confirm."} rows={5} />
        <div className="sm:col-span-2"><SubmitButton>Save notifications</SubmitButton></div>
      </form>
    </Card>}

    {tab === "templates" && <Card title="Email & SMS templates" description={`Available tokens: ${TOKENS}`}><form action={saveBooking} className="grid gap-4"><input type="hidden" name="siteId" value={id} /><input type="hidden" name="section" value="templates" /><Input label="Shop notification subject" name="adminEmailSubject" defaultValue={b?.adminEmailSubject ?? "New appointment: {{customer_name}}"} /><Textarea label="Shop notification email" name="adminEmailTemplate" defaultValue={b?.adminEmailTemplate ?? "New appointment request for {{business_name}}\n\nCustomer: {{customer_name}} · {{customer_phone}} · {{customer_email}}\nVehicle: {{vehicle}}\nWhen: {{date}} at {{time}} · {{dropoff}}\nIssue: {{message}}\n\n{{business_name}} · {{business_phone}} · {{business_address}}"} rows={10} /><Input label="Customer confirmation subject" name="customerEmailSubject" defaultValue={b?.customerEmailSubject ?? "We received your request — {{business_name}}"} /><Textarea label="Customer confirmation email" name="customerEmailTemplate" defaultValue={b?.customerEmailTemplate ?? "Hi {{customer_name}},\n\nThanks for requesting service with {{business_name}}. We received your request for {{date}} at {{time}} and a real advisor will confirm it with you.\n\n{{business_name}}\n{{business_phone}}\n{{business_address}}\n{{business_hours}}"} rows={10} /><Textarea label="SMS message" name="smsTemplate" defaultValue={b?.smsTemplate ?? "{{business_name}}: We received your service request for {{date}} at {{time}}. We'll contact you shortly to confirm. Call {{business_phone}} with questions."} rows={5} /><div><SubmitButton>Save templates</SubmitButton></div></form></Card>}

    {tab === "fields" && <Card title="Extra form fields"><form action={saveBooking} className="grid gap-4"><input type="hidden" name="siteId" value={id} /><input type="hidden" name="section" value="fields" /><BookingFieldsEditor initial={b?.formFields ?? []} /><div><SubmitButton>Save extra fields</SubmitButton></div></form></Card>}

    {tab !== "appointments" && <p className="mt-4 text-xs text-slate-500">Business name, address, phone, email, and hours come from <Link className="font-semibold text-indigo-700" href={`/sites/${id}/business`}>Business info</Link>. Current business: {settings?.businessName ?? "Not configured"}.</p>}
  </>;
}
