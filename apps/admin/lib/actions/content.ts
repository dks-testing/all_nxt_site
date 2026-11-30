"use server";
import bcrypt from "bcryptjs";
import { resolve4, resolveCname } from "node:dns/promises";
import { revalidatePath } from "next/cache";
import {
  getDb, and, eq, asc, sql, siteSettings, themes, media, pages, pageSections, menus, domains, redirects, bookingSettings, platformSettings, appointments, services,
  integrations, users, siteMembers, integrationTypes, appointmentStatus, siteRoles, audit, globalButtonKeys,
  type DayHours, type MenuItem, type DesignOptions,
} from "@platform/db";
import { blockSchemas, blockFields, defaultBlockProps, isBlockType, type Field } from "@platform/db/blocks";
import { cleanRichText } from "@platform/db/rich-text-html";
import { bookingColorRoles, buildPalette, colorRoles, componentColorRoles, componentColors, fontOptions, getThemePalette, normalizeColor, paletteColor } from "@platform/db/theme";
import { fieldsSchema } from "@platform/db/booking-fields";
import { isValidDisabledDateRule } from "@platform/db/booking";
import { isWidgetButtonIdBase } from "@platform/db/widget-buttons";
import { requireSiteAccess, requireSuperAdmin } from "../auth";
import { afterChange } from "../mutate";
import { collections, parseCollectionForm } from "../collections";
import { str, opt, bool, int, lines, emails } from "../forms";
import { run } from "./run";

const DAYS: DayHours["day"][] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/* ---------------- global site settings ---------------- */

export async function saveGlobalSettings(fd: FormData) {
  const siteId = str(fd, "siteId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/site-settings`, async () => {
    const db = getDb();
    const businessName = str(fd, "businessName").trim() || "Untitled";
    const ownerName = str(fd, "ownerName").trim() || (/^Mick(?:'|’)?s Repair$/i.test(businessName) ? "Mick’s" : businessName);
    const globalButtonIds: NonNullable<DesignOptions["globalButtonIds"]> = {};
    for (const key of globalButtonKeys) {
      const value = str(fd, `${key}CtaId`).trim();
      if (!value) continue;
      if (!isWidgetButtonIdBase(value)) throw new Error("Choose a valid button widget ID");
      globalButtonIds[key] = value;
    }
    const buttonHref = (key: keyof typeof globalButtonIds, field: string, fallback: string) => str(fd, field).trim() || (globalButtonIds[key] ? "" : fallback);
    const scheduleCtaHref = buttonHref("schedule", "scheduleCtaHref", "/make-an-appointment/");
    const diagnosticsCtaHref = buttonHref("diagnostics", "diagnosticsCtaHref", "/diagnostics/");
    const tiresCtaHref = buttonHref("tires", "tiresCtaHref", "/tires/");
    const scheduleCtaLabel = str(fd, "scheduleCtaLabel").trim() || "Schedule Service";
    const diagnosticsCtaLabel = str(fd, "diagnosticsCtaLabel").trim() || "Start Diagnostics";
    const tiresCtaLabel = str(fd, "tiresCtaLabel").trim() || "Find the Right Tires";
    const aboutCtaHref = buttonHref("about", "aboutCtaHref", "/about-us/");
    const servicesCtaHref = buttonHref("services", "servicesCtaHref", "/services/");
    const callCtaHref = str(fd, "callCtaHref").trim();
    const aboutCtaLabel = str(fd, "aboutCtaLabel").trim() || "About Us";
    const servicesCtaLabel = str(fd, "servicesCtaLabel").trim() || "View Services";
    const submittedServiceCardCtaLabel = str(fd, "serviceCardCtaLabel").trim();
    const serviceCardCtaLabel = !submittedServiceCardCtaLabel || /^learn more$/i.test(submittedServiceCardCtaLabel) ? "Read More" : submittedServiceCardCtaLabel;
    const callCtaLabel = str(fd, "callCtaLabel").trim() || "Call Now";
    const toolUrl = str(fd, "toolEmbedUrl").trim();
    let inferredToolWidgetKey = "";
    try { inferredToolWidgetKey = new URL(toolUrl).searchParams.get("id")?.trim() ?? ""; } catch { /* URL input validation handles malformed values. */ }
    const toolWidgetKey = str(fd, "toolWidgetKey").trim() || inferredToolWidgetKey;
    if (toolWidgetKey && !/^[A-Za-z0-9_-]+$/.test(toolWidgetKey)) throw new Error("The shared widget key contains invalid characters");
    const toolEnabled = bool(fd, "toolEnabled");

    const [settingsRow] = await db.select({ siteId: siteSettings.siteId }).from(siteSettings).where(eq(siteSettings.siteId, siteId));
    if (settingsRow) await db.update(siteSettings).set({ businessName, ownerName }).where(eq(siteSettings.siteId, siteId));
    else await db.insert(siteSettings).values({ siteId, businessName, ownerName, hours: [] });

    const [themeRow] = await db.select().from(themes).where(eq(themes.siteId, siteId));
    if (!themeRow) throw new Error("Set up branding before saving global links");
    const disabledGlobalButtons = fd.has("globalButtonVisibility")
      ? globalButtonKeys.filter((key) => !bool(fd, `globalButton:${key}:enabled`))
      : themeRow.design?.disabledGlobalButtons;
    await db.update(themes).set({
      design: { ...(themeRow.design ?? {}), disabledGlobalButtons, globalButtonIds, scheduleCtaHref, diagnosticsCtaHref, tiresCtaHref, aboutCtaHref, servicesCtaHref, callCtaHref: callCtaHref || (globalButtonIds.call ? "" : undefined), scheduleCtaLabel, diagnosticsCtaLabel, tiresCtaLabel, aboutCtaLabel, servicesCtaLabel, serviceCardCtaLabel, callCtaLabel },
    }).where(eq(themes.siteId, siteId));

    for (const type of ["tire_finder", "ai_diagnostic"] as const) {
      const config = { url: toolUrl, key: toolWidgetKey, label: "Vehicle tool" };
      const [row] = await db.select().from(integrations).where(and(eq(integrations.siteId, siteId), eq(integrations.type, type)));
      if (row) await db.update(integrations).set({ config, enabled: toolEnabled }).where(eq(integrations.id, row.id));
      else if (toolUrl || toolEnabled) await db.insert(integrations).values({ siteId, type, config, enabled: toolEnabled });
    }

    await afterChange(siteId, user.id, "global-settings.update", { businessName, ownerName });
    return "Site settings saved across the entire site";
  });
}

/* ---------------- business info ---------------- */

export async function saveBusiness(fd: FormData) {
  const siteId = str(fd, "siteId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/business`, async () => {
    const hours: DayHours[] = DAYS.map((day) =>
      bool(fd, `closed_${day}`) ? { day, closed: true } : { day, open: str(fd, `open_${day}`) || "08:00", close: str(fd, `close_${day}`) || "17:00" },
    );
    const rating = str(fd, "ratingValue");
    const values = {
      businessName: str(fd, "businessName") || "Untitled",
      tagline: opt(fd, "tagline"),
      phone: opt(fd, "phone"),
      email: opt(fd, "email"),
      address: { street: str(fd, "street"), city: str(fd, "city"), region: str(fd, "region"), postalCode: str(fd, "postalCode"), country: str(fd, "country") || "US" },
      hours,
      social: Object.fromEntries(["facebook", "instagram", "google", "yelp", "youtube", "x"].map((k) => [k, str(fd, `social_${k}`)]).filter(([, v]) => v)),
      googlePlaceId: opt(fd, "googlePlaceId"),
      ratingValue: rating && !Number.isNaN(Number(rating)) ? Number(rating).toFixed(1) : null,
      ratingCount: str(fd, "ratingCount") ? int(fd, "ratingCount") : null,
      businessType: str(fd, "businessType") || "LocalBusiness",
      serviceArea: opt(fd, "serviceArea"),
      footerNote: opt(fd, "footerNote"),
    };
    const db = getDb();
    const [exists] = await db.select({ id: siteSettings.siteId }).from(siteSettings).where(eq(siteSettings.siteId, siteId));
    if (exists) await db.update(siteSettings).set(values).where(eq(siteSettings.siteId, siteId));
    else await db.insert(siteSettings).values({ siteId, ...values });
    await afterChange(siteId, user.id, "settings.update");
    return "Business info saved";
  });
}

/* ---------------- branding / theme ---------------- */

export async function saveTheme(fd: FormData) {
  const siteId = str(fd, "siteId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/branding`, async () => {
    const font = (k: string) => {
      const v = str(fd, k);
      if (!(fontOptions as readonly string[]).includes(v)) throw new Error("Unsupported font");
      return v;
    };
    const buttonStyle = str(fd, "buttonStyle") as "rounded" | "pill" | "square";
    const skew = Math.min(25, Math.max(-25, Number(str(fd, "buttonSkew") || "0")));
    const textSkew = Math.min(25, Math.max(-25, Number(str(fd, "buttonTextSkew") || String(-skew))));
    const translate = Math.min(12, Math.max(-12, Number(str(fd, "buttonHoverTranslateY") || "-2")));
    if (!Number.isFinite(skew) || !Number.isFinite(textSkew) || !Number.isFinite(translate)) throw new Error("Button transforms must be numbers");
    const headerStyle = str(fd, "headerStyle");
    if (!["standard", "angled"].includes(headerStyle)) throw new Error("Invalid header style");
    const heroStyle = str(fd, "heroStyle") || (headerStyle === "angled" ? "micks-overlay" : "classic");
    if (!["classic", "micks-overlay"].includes(heroStyle)) throw new Error("Invalid home hero layout");
    // Uploaded SVG URLs must belong to the selected site's media library.
    // Clones may retain their original quote until the owner uploads a replacement.
    const quoteSvgUrl = opt(fd, "quoteSvgUrl") ?? undefined;
    const serviceStepIconUrl = opt(fd, "serviceStepIconUrl") ?? undefined;
    const svgUrls = [quoteSvgUrl, serviceStepIconUrl].filter((url): url is string => Boolean(url));
    const db = getDb();
    const [previousTheme] = await db.select({ colors: themes.colors, design: themes.design }).from(themes).where(eq(themes.siteId, siteId));
    const [booking] = await db.select({ appearance: bookingSettings.appearance }).from(bookingSettings).where(eq(bookingSettings.siteId, siteId));
    const previousPalette = getThemePalette({ ...previousTheme, bookingAppearance: booking?.appearance });
    const submission: { roles?: Record<string, number>; swatches?: string[] } | undefined =
      fd.has("palette") ? JSON.parse(str(fd, "palette")) : undefined;
    if (fd.has("palette") && (!Array.isArray(submission?.swatches) || !submission.roles || typeof submission.roles !== "object")) {
      throw new Error("Invalid colour palette");
    }
    const colors = buildPalette(Object.fromEntries(colorRoles.map((role) => {
      const index = submission?.roles?.[role];
      if (submission && index !== undefined && (!Number.isSafeInteger(index) || index < 0 || index >= submission.swatches!.length)) {
        throw new Error(`Invalid palette assignment for ${role}`);
      }
      if (!submission && !fd.has(role)) return [role, paletteColor(previousPalette, role)];
      const input = submission ? (index === undefined ? undefined : submission.swatches![index]) : str(fd, role);
      const color = normalizeColor(input);
      if (!color && (index !== undefined || input || !(role in componentColors))) throw new Error(`${role} must be a hex colour like #1d4ed8`);
      if (color && (role.startsWith("quoteSvg") || role.startsWith("serviceStepIcon")) && color.length !== 7) {
        throw new Error(`${role} must be a six-digit hex colour`);
      }
      return [role, color];
    })));
    const inheritedUrls = [previousTheme?.design?.quoteSvgUrl, previousTheme?.design?.serviceStepIconUrl, ...(previousTheme?.design?.serviceTrustIconUrls ?? [])];
    for (const svgUrl of new Set(svgUrls)) {
      const validPath = /^\/images_nextjs\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.svg$/i.test(svgUrl);
      if (!validPath) throw new Error("Choose an uploaded SVG from the media picker");
      const [siteAsset] = await getDb().select({ id: media.id }).from(media)
        .where(and(eq(media.siteId, siteId), eq(media.url, svgUrl)));
      if (!siteAsset && !inheritedUrls.includes(svgUrl)) throw new Error("Each SVG must be uploaded to this website");
    }
    const design: DesignOptions = {
      // Preserve older per-site design settings which this editor does not expose.
      // Otherwise saving colors can silently erase icons and custom layout options.
      ...(previousTheme?.design ?? {}),
      headerStyle: headerStyle as "standard" | "angled",
      heroStyle: heroStyle as "classic" | "micks-overlay",
      quoteSvgUrl,
      serviceStepIconUrl,
      innerHeroImageUrl: opt(fd, "innerHeroImageUrl") ?? undefined,
      serviceDefaultImageUrl: opt(fd, "serviceDefaultImageUrl") ?? undefined,
      serviceBadgeOneUrl: opt(fd, "serviceBadgeOneUrl") ?? undefined,
      serviceBadgeTwoUrl: opt(fd, "serviceBadgeTwoUrl") ?? undefined,
      serviceBadgeThreeUrl: opt(fd, "serviceBadgeThreeUrl") ?? undefined,
      serviceBadgeOneLink: opt(fd, "serviceBadgeOneLink") ?? undefined,
      serviceBadgeTwoLink: opt(fd, "serviceBadgeTwoLink") ?? undefined,
      serviceBadgeThreeLink: opt(fd, "serviceBadgeThreeLink") ?? undefined,
      serviceBadgeOneAlt: opt(fd, "serviceBadgeOneAlt") ?? undefined,
      serviceBadgeTwoAlt: opt(fd, "serviceBadgeTwoAlt") ?? undefined,
      serviceBadgeThreeAlt: opt(fd, "serviceBadgeThreeAlt") ?? undefined,
      serviceBadgeOneVisible: bool(fd, "serviceBadgeOneVisible"),
      serviceBadgeTwoVisible: bool(fd, "serviceBadgeTwoVisible"),
      serviceBadgeThreeVisible: bool(fd, "serviceBadgeThreeVisible"),
      serviceProcessImageUrl: opt(fd, "serviceProcessImageUrl") ?? undefined,
      serviceTrustImageUrl: opt(fd, "serviceTrustImageUrl") ?? undefined,
      serviceVehicleImageUrl: opt(fd, "serviceVehicleImageUrl") ?? undefined,
      footerBackgroundImageUrl: opt(fd, "footerBackgroundImageUrl") ?? undefined,
      footerPoweredLogoUrl: opt(fd, "footerPoweredLogoUrl") ?? undefined,
      footerPoweredLink: opt(fd, "footerPoweredLink") ?? undefined,
      footerPoweredText: opt(fd, "footerPoweredText") ?? undefined,
      footerFacebookText: opt(fd, "footerFacebookText") ?? undefined,
      diagnosticsImageUrl: opt(fd, "diagnosticsImageUrl") ?? undefined,
      tiresImageUrl: opt(fd, "tiresImageUrl") ?? undefined,
      scheduleCtaHref: opt(fd, "scheduleCtaHref") ?? undefined,
      diagnosticsCtaHref: opt(fd, "diagnosticsCtaHref") ?? undefined,
      tiresCtaHref: opt(fd, "tiresCtaHref") ?? undefined,
      buttonSkew: skew, buttonTextSkew: textSkew, buttonHoverTranslateY: translate,
      footerRedlineHiddenPages: previousTheme?.design?.footerRedlineHiddenPages ?? [],
      footerLogosHiddenPages: previousTheme?.design?.footerLogosHiddenPages ?? [],
    };
    for (const role of componentColorRoles) delete design[role];
    delete design.serviceTrustIconColor;
    delete design.serviceTrustIconHoverColor;
    const values = {
      logoUrl: opt(fd, "logoUrl"), logoDarkUrl: opt(fd, "logoDarkUrl"), faviconUrl: opt(fd, "faviconUrl"),
      colors, fonts: { heading: font("fontHeading"), body: font("fontBody") },
      radius: /^[0-9.]+(rem|px)$/.test(str(fd, "radius")) ? str(fd, "radius") : "0.75rem",
      buttonStyle: ["rounded", "pill", "square"].includes(buttonStyle) ? buttonStyle : "rounded",
      customCss: opt(fd, "customCss"),
      design,
    };
    await db.transaction(async (tx) => {
      await tx.insert(themes).values({ siteId, ...values }).onDuplicateKeyUpdate({ set: values });
      await tx.update(bookingSettings).set({
        appearance: sql`JSON_REMOVE(${bookingSettings.appearance}, '$.accentColor', '$.accentTextColor',
          ${sql.join(bookingColorRoles.map((role) => sql`${`$.${role}`}`), sql`, `)})`,
      }).where(eq(bookingSettings.siteId, siteId));
    });
    await afterChange(siteId, user.id, "theme.update");
    return "Branding saved";
  });
}

/* ---------------- pages ---------------- */

const cleanSlug = (v: string) => v.trim().replace(/^\/+|\/+$/g, "").toLowerCase().replace(/[^a-z0-9/-]+/g, "-");

export async function createPage(fd: FormData) {
  const siteId = str(fd, "siteId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/pages`, async () => {
    const title = str(fd, "title");
    if (!title) throw new Error("Title is required");
    const slug = cleanSlug(str(fd, "slug") || title);
    const db = getDb();
    const [clash] = await db.select({ id: pages.id }).from(pages).where(and(eq(pages.siteId, siteId), eq(pages.slug, slug)));
    if (clash) throw new Error(`A page with /${slug}/ already exists`);
    const id = crypto.randomUUID();
    const count = (await db.select({ id: pages.id }).from(pages).where(eq(pages.siteId, siteId))).length;
    await db.insert(pages).values({ id, siteId, slug, title, status: "DRAFT", sortOrder: count, showInNav: false });
    await db.insert(pageSections).values({ siteId, pageId: id, type: "rich_text", sortOrder: 0, props: { heading: title, body: "" } });
    await afterChange(siteId, user.id, "page.create", { slug });
    return { ok: "Page created as draft", to: `/sites/${siteId}/pages/${id}` };
  });
}

export async function savePageMeta(fd: FormData) {
  const siteId = str(fd, "siteId");
  const pageId = str(fd, "pageId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/pages/${pageId}`, async () => {
    const slug = cleanSlug(str(fd, "slug"));
    const db = getDb();
    const [clash] = await db.select({ id: pages.id }).from(pages).where(and(eq(pages.siteId, siteId), eq(pages.slug, slug)));
    if (clash && clash.id !== pageId) throw new Error(`Another page already uses /${slug}/`);
    const [original] = await db.select({ slug: pages.slug }).from(pages).where(and(eq(pages.id, pageId), eq(pages.siteId, siteId)));
    if (!original) throw new Error("Page not found");
    if (original.slug === "" && slug !== "") throw new Error("The homepage slug cannot change");
    if (original.slug !== "" && slug === "") throw new Error("Only the homepage may have an empty slug");
    const canonicalUrl = opt(fd, "canonicalUrl");
    if (canonicalUrl && !/^https:\/\/[^\s]+$/.test(canonicalUrl) && !canonicalUrl.startsWith("/")) throw new Error("Canonical must be an HTTPS URL or a path starting with /");
    await db.transaction(async (tx) => {
      await tx.update(pages).set({
        title: str(fd, "title"), slug, status: str(fd, "status") === "PUBLISHED" ? "PUBLISHED" : "DRAFT",
        seoTitle: opt(fd, "seoTitle"), seoDescription: opt(fd, "seoDescription"), seoKeywords: opt(fd, "seoKeywords"), ogImage: opt(fd, "ogImage"), showInNav: bool(fd, "showInNav"),
        canonicalUrl, noIndex: bool(fd, "noIndex"), noFollow: bool(fd, "noFollow"),
      }).where(and(eq(pages.id, pageId), eq(pages.siteId, siteId)));
      if (original.slug && original.slug !== slug) {
        const fromPath = `/${original.slug}/`;
        const toPath = `/${slug}/`;
        const [existing] = await tx.select({ id: redirects.id }).from(redirects).where(and(eq(redirects.siteId, siteId), eq(redirects.fromPath, fromPath)));
        if (existing) await tx.update(redirects).set({ toPath, code: 301 }).where(eq(redirects.id, existing.id));
        else await tx.insert(redirects).values({ siteId, fromPath, toPath, code: 301 });
      }
    });
    await afterChange(siteId, user.id, "page.update", { pageId, slug });
    return "Page saved";
  });
}

export async function deletePage(fd: FormData) {
  const siteId = str(fd, "siteId");
  const pageId = str(fd, "pageId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/pages`, async () => {
    const db = getDb();
    const [p] = await db.select().from(pages).where(and(eq(pages.id, pageId), eq(pages.siteId, siteId)));
    if (!p) throw new Error("Page not found");
    if (p.slug === "") throw new Error("The home page can't be deleted");
    await db.delete(pageSections).where(and(eq(pageSections.pageId, pageId), eq(pageSections.siteId, siteId)));
    await db.delete(pages).where(eq(pages.id, pageId));
    await afterChange(siteId, user.id, "page.delete", { slug: p.slug });
    return { ok: "Page deleted", to: `/sites/${siteId}/pages` };
  });
}

/* ---------------- sections ---------------- */

function setPath(obj: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split(".");
  let cur = obj;
  keys.slice(0, -1).forEach((k) => {
    if (typeof cur[k] !== "object" || cur[k] === null) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  });
  cur[keys.at(-1)!] = value;
}

function readField(fd: FormData, f: Field): unknown {
  const raw = String(fd.get(`p:${f.path}`) ?? "");
  switch (f.kind) {
    case "boolean": return fd.get(`p:${f.path}`) === "on";
    case "number": return raw.trim() === "" ? undefined : Number(raw);
    case "image": return raw.trim();
    case "image-list": return fd.getAll(`p:${f.path}`).map(String);
    case "team": return fd.getAll(`p:${f.path}`).map(String).filter(Boolean);
    case "rich-text": return cleanRichText(raw) || undefined;
    case "rich-text-items": {
      const headings = fd.getAll(`p:${f.path}.heading`).map(String);
      const headingTags = fd.getAll(`p:${f.path}.headingTag`).map(String);
      const bodies = fd.getAll(`p:${f.path}.body`).map(String);
      if (headings.length !== headingTags.length || headings.length !== bodies.length) throw new Error("Rich-text content sections are incomplete");
      return headings.map((heading, index) => ({
        heading: heading.trim(),
        headingTag: headingTags[index],
        body: cleanRichText(bodies[index]),
      })).filter((item) => item.heading || item.body);
    }
    case "list": return lines(raw);
    case "pairs": return lines(raw).map((l) => {
      const [a, ...b] = l.split("|");
      return { [f.keys[0]]: a.trim(), [f.keys[1]]: b.join("|").trim() };
    });
    default: return raw.trim() === "" ? undefined : raw.trim();
  }
}

/** Drops link objects whose label and href are both empty, so optional buttons validate. */
function pruneEmptyLinks(props: Record<string, unknown>) {
  for (const [k, v] of Object.entries(props)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if ("label" in o || "href" in o) {
        if (!o.label && !o.href) delete props[k];
      }
    }
  }
  return props;
}

export async function addSection(fd: FormData) {
  const siteId = str(fd, "siteId");
  const pageId = str(fd, "pageId");
  const type = str(fd, "type");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/pages/${pageId}`, async () => {
    if (!isBlockType(type)) throw new Error("Unknown section type");
    const db = getDb();
    const [p] = await db.select({ id: pages.id }).from(pages).where(and(eq(pages.id, pageId), eq(pages.siteId, siteId)));
    if (!p) throw new Error("Page not found");
    const existing = await db.select({ id: pageSections.id }).from(pageSections).where(eq(pageSections.pageId, pageId));
    const id = crypto.randomUUID();
    await db.insert(pageSections).values({ id, siteId, pageId, type, props: defaultBlockProps(type), sortOrder: existing.length });
    await afterChange(siteId, user.id, "section.add", { pageId, type });
    return { ok: "Section added", to: `/sites/${siteId}/pages/${pageId}#s-${id}` };
  });
}

export async function saveSection(fd: FormData) {
  const siteId = str(fd, "siteId");
  const pageId = str(fd, "pageId");
  const sectionId = str(fd, "sectionId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/pages/${pageId}`, async () => {
    const db = getDb();
    const [sec] = await db.select().from(pageSections).where(and(eq(pageSections.id, sectionId), eq(pageSections.siteId, siteId)));
    if (!sec || !isBlockType(sec.type)) throw new Error("Section not found");
    const props: Record<string, unknown> = {};
    for (const f of blockFields[sec.type]) {
      const v = readField(fd, f);
      if (v !== undefined) setPath(props, f.path, v);
    }
    const parsed = blockSchemas[sec.type].safeParse(pruneEmptyLinks(props));
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      throw new Error(`Check "${i.path.join(".")}": ${i.message}`);
    }
    await db.update(pageSections).set({ props: parsed.data as Record<string, unknown>, isVisible: bool(fd, "isVisible") }).where(eq(pageSections.id, sectionId));
    await afterChange(siteId, user.id, "section.update", { pageId, sectionId, type: sec.type });
    return "Section saved";
  });
}

export async function sectionOp(fd: FormData) {
  const siteId = str(fd, "siteId");
  const pageId = str(fd, "pageId");
  const sectionId = str(fd, "sectionId");
  const op = str(fd, "op");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/pages/${pageId}`, async () => {
    const db = getDb();
    const list = await db
      .select()
      .from(pageSections)
      .where(and(eq(pageSections.pageId, pageId), eq(pageSections.siteId, siteId)))
      .orderBy(asc(pageSections.sortOrder));
    const i = list.findIndex((x) => x.id === sectionId);
    if (i < 0) throw new Error("Section not found");
    if (op === "delete") {
      await db.delete(pageSections).where(eq(pageSections.id, sectionId));
      list.splice(i, 1);
    } else if (op === "up" || op === "down") {
      const j = op === "up" ? i - 1 : i + 1;
      if (j < 0 || j >= list.length) return "Already at the edge";
      [list[i], list[j]] = [list[j], list[i]];
    } else if (op === "duplicate") {
      const copy = { ...list[i], id: crypto.randomUUID() };
      await db.insert(pageSections).values(copy);
      list.splice(i + 1, 0, copy);
    } else throw new Error("Unknown operation");
    await Promise.all(list.map((s, idx) => db.update(pageSections).set({ sortOrder: idx }).where(eq(pageSections.id, s.id))));
    await afterChange(siteId, user.id, `section.${op}`, { pageId, sectionId });
    return { delete: "Section deleted", up: "Moved up", down: "Moved down", duplicate: "Section duplicated" }[op]!;
  });
}

export async function reorderSections(fd: FormData) {
  const siteId = str(fd, "siteId");
  const pageId = str(fd, "pageId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/pages/${pageId}`, async () => {
    let order: string[];
    try { order = JSON.parse(str(fd, "order")); } catch { throw new Error("Invalid section order"); }
    if (!Array.isArray(order) || new Set(order).size !== order.length || order.some((id) => !/^[a-f0-9-]{36}$/i.test(id))) throw new Error("Invalid section order");
    const db = getDb();
    const rows = await db.select({ id: pageSections.id }).from(pageSections).where(and(eq(pageSections.siteId, siteId), eq(pageSections.pageId, pageId)));
    if (rows.length !== order.length || rows.some((row) => !order.includes(row.id))) throw new Error("Section list changed; refresh and try again");
    await db.transaction(async (tx) => Promise.all(order.map((id, sortOrder) => tx.update(pageSections).set({ sortOrder }).where(and(eq(pageSections.id, id), eq(pageSections.siteId, siteId))))));
    await afterChange(siteId, user.id, "sections.reorder", { pageId });
    return "Section order saved";
  });
}

/* ---------------- collections (services, specials, faqs, ...) ---------------- */

function collectionReturnPath(siteId: string, key: string, fd: FormData) {
  const requested = str(fd, "returnTo");
  const prefix = `/sites/${siteId}/pages/`;
  const suffix = requested.startsWith(prefix) ? requested.slice(prefix.length) : "";
  return /^[a-f0-9-]{36}(?:\?open=[a-f0-9-]{36})?$/i.test(suffix)
    ? requested
    : `/sites/${siteId}/c/${key}`;
}

export async function saveCollectionItem(fd: FormData) {
  const siteId = str(fd, "siteId");
  const key = str(fd, "collection");
  const itemId = str(fd, "itemId");
  const def = collections[key];
  const { user } = await requireSiteAccess(siteId);
  const returnPath = collectionReturnPath(siteId, key, fd);
  return run(returnPath, async () => {
    if (!def) throw new Error("Unknown collection");
    const values = parseCollectionForm(def, fd);
    const db = getDb();
    if (itemId) {
      await db.update(def.table).set(values).where(and(eq(def.table.id, itemId), eq(def.table.siteId, siteId)));
    } else {
      const count = (await db.select({ id: def.table.id }).from(def.table).where(eq(def.table.siteId, siteId))).length;
      await db.insert(def.table).values({ ...values, siteId, ...(def.sortable ? { sortOrder: count } : {}) });
    }
    await afterChange(siteId, user.id, `${key}.${itemId ? "update" : "create"}`);
    return { ok: `${def.singular.charAt(0).toUpperCase() + def.singular.slice(1)} saved`, to: returnPath };
  });
}

export async function collectionOp(fd: FormData) {
  const siteId = str(fd, "siteId");
  const key = str(fd, "collection");
  const itemId = str(fd, "itemId");
  const op = str(fd, "op");
  const def = collections[key];
  const { user } = await requireSiteAccess(siteId);
  return run(collectionReturnPath(siteId, key, fd), async () => {
    if (!def) throw new Error("Unknown collection");
    const db = getDb();
    if (op === "delete") {
      await db.delete(def.table).where(and(eq(def.table.id, itemId), eq(def.table.siteId, siteId)));
    } else if ((op === "up" || op === "down") && def.sortable) {
      const list = (await db.select().from(def.table).where(eq(def.table.siteId, siteId)).orderBy(asc(def.table.sortOrder))) as { id: string }[];
      const i = list.findIndex((x: { id: string }) => x.id === itemId);
      const j = op === "up" ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= list.length) return "Already at the edge";
      [list[i], list[j]] = [list[j], list[i]];
      await Promise.all(list.map((x: { id: string }, idx: number) => db.update(def.table).set({ sortOrder: idx }).where(eq(def.table.id, x.id))));
    } else throw new Error("Unknown operation");
    await afterChange(siteId, user.id, `${key}.${op}`, { itemId });
    return op === "delete" ? "Deleted" : "Reordered";
  });
}

/* ---------------- navigation ---------------- */

/** "Label | /href" per line; indent with two spaces (or start with "-") for a dropdown child. */
function parseMenu(text: string): MenuItem[] {
  const items: MenuItem[] = [];
  for (const rawLine of text.replace(/\r/g, "").split("\n")) {
    if (!rawLine.trim()) continue;
    const child = /^(\s{2,}|\t|-\s)/.test(rawLine);
    const [label, href, badge] = rawLine.replace(/^\s*-\s*/, "").split("|").map((x) => x.trim());
    if (!label || !href) throw new Error(`Menu line needs "Label | /link": ${rawLine.trim()}`);
    if (child && items.length) (items.at(-1)!.children ??= []).push({ label, href, ...(badge ? { badge } : {}) });
    else items.push({ label, href, ...(badge ? { badge } : {}) });
  }
  return items;
}

export async function saveMenus(fd: FormData) {
  const siteId = str(fd, "siteId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/navigation`, async () => {
    const db = getDb();
    for (const location of ["header", "footer"] as const) {
      const raw = str(fd, `${location}Json`);
      let items: MenuItem[];
      if (raw) {
        let value: unknown;
        try { value = JSON.parse(raw); } catch { throw new Error("Navigation data is invalid"); }
        if (!Array.isArray(value)) throw new Error("Navigation data is invalid");
        items = value.map((item) => ({
          label: String(item?.label ?? "").trim(), href: String(item?.href ?? "").trim(),
          children: Array.isArray(item?.children) ? item.children.map((child: Record<string, unknown>) => ({ label: String(child.label ?? "").trim(), href: String(child.href ?? "").trim() })).filter((child: MenuItem) => child.label && child.href) : undefined,
        })).filter((item) => item.label && item.href) as MenuItem[];
      } else items = parseMenu(str(fd, location));
      const [m] = await db.select().from(menus).where(and(eq(menus.siteId, siteId), eq(menus.location, location)));
      if (m) await db.update(menus).set({ items }).where(eq(menus.id, m.id));
      else await db.insert(menus).values({ siteId, location, items });
    }
    const [pageRows, serviceRows] = await Promise.all([
      db.select({ slug: pages.slug }).from(pages).where(eq(pages.siteId, siteId)),
      db.select({ slug: services.slug }).from(services).where(eq(services.siteId, siteId)),
    ]);
    const targets = [...new Set([...pageRows, ...serviceRows].map((row) => row.slug).filter(Boolean))];
    const shownRedline = new Set(fd.getAll("footerRedlineVisible").map(String));
    const shownLogos = new Set(fd.getAll("footerLogosVisible").map(String));
    const footerRedlineHiddenPages = targets.filter((slug) => !shownRedline.has(slug));
    const footerLogosHiddenPages = targets.filter((slug) => !shownLogos.has(slug));
    const [theme] = await db.select({ design: themes.design }).from(themes).where(eq(themes.siteId, siteId));
    if (theme) await db.update(themes).set({ design: { ...(theme.design ?? {}), footerRedlineHiddenPages, footerLogosHiddenPages } }).where(eq(themes.siteId, siteId));
    await afterChange(siteId, user.id, "menus.update");
    return "Navigation saved";
  });
}

/* ---------------- domains ---------------- */

export async function domainOp(fd: FormData) {
  const siteId = str(fd, "siteId");
  const op = str(fd, "op");
  const { user } = await requireSiteAccess(siteId, "OWNER");
  return run(`/sites/${siteId}/domains`, async () => {
    const db = getDb();
    if (op === "add") {
      const hostname = str(fd, "hostname").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname)) throw new Error("Enter a domain like example.com");
      const [taken] = await db.select().from(domains).where(eq(domains.hostname, hostname));
      if (taken) throw new Error(taken.siteId === siteId ? "Already added" : "That domain belongs to another site");
      const existing = await db.select().from(domains).where(eq(domains.siteId, siteId));
      await db.insert(domains).values({ siteId, hostname, isPrimary: existing.length === 0 });
      await afterChange(siteId, user.id, "domain.add", { hostname });
      return `Added ${hostname}. Point its DNS at the platform (see instructions).`;
    }
    const id = str(fd, "domainId");
    const [d] = await db.select().from(domains).where(and(eq(domains.id, id), eq(domains.siteId, siteId)));
    if (!d) throw new Error("Domain not found");
    if (op === "remove") await db.delete(domains).where(eq(domains.id, id));
    else if (op === "primary") {
      await db.update(domains).set({ isPrimary: false }).where(eq(domains.siteId, siteId));
      await db.update(domains).set({ isPrimary: true }).where(eq(domains.id, id));
    } else if (op === "verify") {
      // DNS checks do not prove the hosting provider has issued an SSL certificate.
      const expectedA = process.env.DOMAIN_EXPECTED_A?.trim();
      const expectedCname = process.env.DOMAIN_EXPECTED_CNAME?.trim().replace(/\.$/, "").toLowerCase();
      if (!expectedA && !expectedCname) throw new Error("Configure DOMAIN_EXPECTED_A or DOMAIN_EXPECTED_CNAME before verifying domains");
      const [addresses, aliases] = await Promise.all([
        resolve4(d.hostname).catch(() => [] as string[]),
        resolveCname(d.hostname).catch(() => [] as string[]),
      ]);
      const matchingA = Boolean(expectedA && addresses.includes(expectedA));
      const matchingCname = Boolean(expectedCname && aliases.some((a) => a.replace(/\.$/, "").toLowerCase() === expectedCname));
      if (!matchingA && !matchingCname) throw new Error("DNS does not point to the configured platform target yet");
      await db.update(domains).set({ verified: true, sslStatus: "PENDING" }).where(eq(domains.id, id));
    } else throw new Error("Unknown operation");
    await afterChange(siteId, user.id, `domain.${op}`, { hostname: d.hostname });
    return { remove: "Domain removed", primary: "Primary domain updated", verify: "DNS verified; check SSL with your hosting provider" }[op]!;
  });
}

/* ---------------- booking ---------------- */

export async function saveBooking(fd: FormData) {
  const siteId = str(fd, "siteId");
  const { user } = await requireSiteAccess(siteId);
  const section = str(fd, "section") || "availability";
  if (section === "vehicle-api") {
    const admin = await requireSuperAdmin();
    return run(`/sites/${siteId}/booking?tab=vehicle-api`, async () => {
      const db = getDb();
      const [current] = await db
        .select({ vehicleApi: platformSettings.vehicleApi })
        .from(platformSettings)
        .where(eq(platformSettings.id, "global"));
      const existing = current?.vehicleApi ?? {};
      const plateToVinToken = bool(fd, "clearPlateToVinToken") ? "" : str(fd, "plateToVinToken") || existing.plateToVinToken || "";
      const clearCarApi = bool(fd, "clearCarApiCredentials");
      const carApiToken = clearCarApi ? "" : str(fd, "carApiToken") || existing.carApiToken || "";
      const carApiSecret = clearCarApi ? "" : str(fd, "carApiSecret") || existing.carApiSecret || "";
      if (Boolean(carApiToken) !== Boolean(carApiSecret)) throw new Error("Enter both the CarAPI token and secret");
      const vehicleApi = { plateToVinToken, carApiToken, carApiSecret };
      if (current) await db.update(platformSettings).set({ vehicleApi }).where(eq(platformSettings.id, "global"));
      else await db.insert(platformSettings).values({ id: "global", vehicleApi });
      await audit(admin.id, null, "platform.vehicle-api.update", {
        plateToVinConfigured: Boolean(plateToVinToken),
        carApiConfigured: Boolean(carApiToken && carApiSecret),
      });
      revalidatePath("/sites", "layout");
      return "Global vehicle API settings saved for all websites";
    });
  }
  return run(`/sites/${siteId}/booking`, async () => {
    const values: Partial<typeof bookingSettings.$inferInsert> = {};
    if (section === "availability") {
      const time = (k: string) => {
        const v = str(fd, k);
        if (!/^\d{2}:\d{2}$/.test(v)) throw new Error("Times must be HH:MM");
        return v;
      };
      values.enabled = bool(fd, "enabled");
      values.slotMinutes = Math.max(10, int(fd, "slotMinutes", 30));
      values.openTime = time("openTime");
      values.closeTime = time("closeTime");
      values.closedDays = [0, 1, 2, 3, 4, 5, 6].filter((d) => bool(fd, `closed_${d}`));
      values.leadDays = Math.max(0, int(fd, "leadDays", 0));
      values.disabledDates = [...new Set(lines(str(fd, "disabledDates")).filter(isValidDisabledDateRule))];
    } else if (section === "appearance") {
      values.appearance = {
        logoUrl: str(fd, "logoUrl"),
        landingHeading: str(fd, "landingHeading") || "Book Your Service",
        appointmentHeading: str(fd, "appointmentHeading") || "Schedule Your Service Online",
      };
    } else if (section === "notifications") {
      const parseEmails = (field: string, label: string) => {
        const parsed = [...new Set(emails(str(fd, field)).map((value) => value.toLowerCase()))];
        const invalid = parsed.find((value) => value.length > 191 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
        if (invalid) throw new Error(`${label} contains an invalid email address: ${invalid}`);
        return parsed;
      };
      const parseSingleEmail = (field: string, label: string) => {
        const parsed = parseEmails(field, label);
        if (parsed.length > 1) throw new Error(`${label} accepts one email address`);
        return parsed[0] ?? null;
      };
      values.notifyEmails = parseEmails("notifyEmails", "To");
      values.notifyFromEmail = parseSingleEmail("notifyFromEmail", "From");
      values.notifyCcEmails = parseEmails("notifyCcEmails", "Cc");
      values.notifyBccEmails = parseEmails("notifyBccEmails", "Bcc");
      values.notifyReplyToEmail = parseSingleEmail("notifyReplyToEmail", "Reply-To");
      values.notifySms = lines(str(fd, "notifySms"));
      values.confirmationMessage = opt(fd, "confirmationMessage");
    } else if (section === "templates") {
      values.adminEmailSubject = opt(fd, "adminEmailSubject");
      values.adminEmailTemplate = opt(fd, "adminEmailTemplate");
      values.customerEmailSubject = opt(fd, "customerEmailSubject");
      values.customerEmailTemplate = opt(fd, "customerEmailTemplate");
      values.smsTemplate = opt(fd, "smsTemplate");
    } else if (section === "fields") {
      let parsedFields: unknown;
      try { parsedFields = JSON.parse(str(fd, "formFields") || "[]"); }
      catch { throw new Error("Booking field settings are invalid JSON"); }
      const result = fieldsSchema.safeParse(parsedFields);
      if (!result.success) throw new Error(`Booking fields: ${result.error.issues[0].message}`);
      values.formFields = result.data;
    } else throw new Error("Unknown booking settings section");
    const db = getDb();
    const [b] = await db.select().from(bookingSettings).where(eq(bookingSettings.siteId, siteId));
    if (b) {
      const appearance = values.appearance;
      await db.update(bookingSettings).set(appearance ? {
        appearance: sql`JSON_SET(COALESCE(${bookingSettings.appearance}, JSON_OBJECT()),
          '$.logoUrl', ${appearance.logoUrl}, '$.landingHeading', ${appearance.landingHeading},
          '$.appointmentHeading', ${appearance.appointmentHeading})`,
      } : values).where(eq(bookingSettings.siteId, siteId));
    }
    else await db.insert(bookingSettings).values({ siteId, closedDays: [0, 6], notifyEmails: [], notifySms: [], ...values });
    await afterChange(siteId, user.id, "booking.update");
    return "Booking settings saved";
  });
}

export async function setAppointmentStatus(fd: FormData) {
  const siteId = str(fd, "siteId");
  const id = str(fd, "appointmentId");
  const status = str(fd, "status") as (typeof appointmentStatus)[number];
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/booking`, async () => {
    if (!appointmentStatus.includes(status)) throw new Error("Bad status");
    await getDb().update(appointments).set({ status }).where(and(eq(appointments.id, id), eq(appointments.siteId, siteId)));
    await audit(user.id, siteId, "appointment.status", { id, status });
    revalidatePath(`/sites/${siteId}/booking`);
    return `Marked ${status.toLowerCase()}`;
  });
}

/* ---------------- integrations ---------------- */

export async function saveIntegrations(fd: FormData) {
  const siteId = str(fd, "siteId");
  const { user } = await requireSiteAccess(siteId);
  return run(`/sites/${siteId}/integrations`, async () => {
    const db = getDb();
    const configs: Record<(typeof integrationTypes)[number], Record<string, string>> = {
      ga4: { measurementId: str(fd, "ga4_measurementId") },
      gtm: { containerId: str(fd, "gtm_containerId") },
      meta_pixel: { pixelId: str(fd, "meta_pixel_pixelId") },
      tire_finder: { url: str(fd, "tire_finder_url"), label: str(fd, "tire_finder_label") || "Tire finder" },
      ai_diagnostic: { url: str(fd, "ai_diagnostic_url"), label: str(fd, "ai_diagnostic_label") || "AI diagnostic tool" },
      chat: { url: str(fd, "chat_url") },
      custom_head: { note: str(fd, "custom_head_note") },
    };
    for (const type of integrationTypes.filter((item) => item !== "tire_finder" && item !== "ai_diagnostic")) {
      const config = configs[type];
      const enabled = bool(fd, `${type}_enabled`);
      const [row] = await db.select().from(integrations).where(and(eq(integrations.siteId, siteId), eq(integrations.type, type)));
      if (row) await db.update(integrations).set({ config, enabled }).where(eq(integrations.id, row.id));
      else if (enabled || Object.values(config).some(Boolean)) await db.insert(integrations).values({ siteId, type, config, enabled });
    }
    await afterChange(siteId, user.id, "integrations.update");
    return "Integrations saved";
  });
}

/* ---------------- users & members ---------------- */

export async function createUser(fd: FormData) {
  const admin = await requireSuperAdmin();
  return run(`/users`, async () => {
    const email = str(fd, "email").toLowerCase();
    const password = str(fd, "password");
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error("Valid email required");
    if (password.length < 10) throw new Error("Password must be at least 10 characters");
    const db = getDb();
    const [exists] = await db.select().from(users).where(eq(users.email, email));
    if (exists) throw new Error("User already exists");
    const id = crypto.randomUUID();
    await db.insert(users).values({ id, email, name: opt(fd, "name"), passwordHash: await bcrypt.hash(password, 10), globalRole: str(fd, "globalRole") === "SUPER_ADMIN" ? "SUPER_ADMIN" : "USER" });
    const siteId = str(fd, "siteId");
    if (siteId) await db.insert(siteMembers).values({ siteId, userId: id, role: (siteRoles as readonly string[]).includes(str(fd, "role")) ? (str(fd, "role") as "EDITOR") : "EDITOR" });
    await audit(admin.id, siteId || null, "user.create", { email });
    return `User ${email} created`;
  });
}

export async function memberOp(fd: FormData) {
  const siteId = str(fd, "siteId");
  const op = str(fd, "op");
  const { user } = await requireSiteAccess(siteId, "OWNER");
  return run(`/sites/${siteId}/team`, async () => {
    const db = getDb();
    if (op === "add") {
      const [u] = await db.select().from(users).where(eq(users.email, str(fd, "email").toLowerCase()));
      if (!u) throw new Error("No user with that email. Create them under Users first.");
      const role = str(fd, "role") as "OWNER" | "EDITOR" | "VIEWER";
      if (!siteRoles.includes(role)) throw new Error("Bad role");
      const [m] = await db.select().from(siteMembers).where(and(eq(siteMembers.siteId, siteId), eq(siteMembers.userId, u.id)));
      if (m) await db.update(siteMembers).set({ role }).where(eq(siteMembers.id, m.id));
      else await db.insert(siteMembers).values({ siteId, userId: u.id, role });
      await audit(user.id, siteId, "member.add", { email: u.email, role });
      revalidatePath(`/sites/${siteId}/team`);
      return `${u.email} is now ${role.toLowerCase()}`;
    }
    if (op === "remove") {
      await db.delete(siteMembers).where(and(eq(siteMembers.id, str(fd, "memberId")), eq(siteMembers.siteId, siteId)));
      await audit(user.id, siteId, "member.remove");
      revalidatePath(`/sites/${siteId}/team`);
      return "Removed";
    }
    throw new Error("Unknown operation");
  });
}
