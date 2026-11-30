import type { Metadata } from "next";
import { AttendanceRegister } from "@/components/labour/attendance-register";

export const metadata: Metadata = { title: "Daily attendance" };

export default function Page() {
  return <AttendanceRegister />;
}
