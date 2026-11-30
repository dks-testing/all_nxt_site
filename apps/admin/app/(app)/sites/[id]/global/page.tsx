import { redirect } from "next/navigation";

export default async function LegacyGlobalSettingsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  redirect(`/sites/${id}/site-settings`);
}
