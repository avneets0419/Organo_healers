import type { Metadata } from "next";
import { JobsView } from "@/components/labour/jobs-view";

export const metadata: Metadata = { title: "Occasional jobs" };

export default function Page() {
  return <JobsView />;
}
