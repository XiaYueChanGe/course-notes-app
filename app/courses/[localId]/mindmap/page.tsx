import { redirect } from "next/navigation";

export default async function CourseMindmapPage({ params }: { params: Promise<{ localId: string }> }) {
  const { localId } = await params;
  redirect(`/courses/${localId}/notes`);
}
