import { notFound } from "next/navigation";
import DevSeedClient from "@/components/DevSeedClient";

export default function DevSeedPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <DevSeedClient />;
}
