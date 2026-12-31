"use client";

import DriverNav from "@/components/driver-nav";
import ScanCount from "@/components/scan-count";

export default function DriverCountPage() {
  return (
    <>
      <DriverNav />
      <ScanCount driverMode />
    </>
  );
}
