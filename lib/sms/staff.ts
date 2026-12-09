import { NextRequest } from 'next/server'
import { STAFF_COOKIE, verifyStaffToken } from '@/lib/staffGate'

/**
 * The texts desk reaches customers, so its routes check the staff sign-in
 * themselves, whatever STAFF_GATE_MODE says (proxy.ts also enforces it).
 */
export async function isStaff(req: NextRequest): Promise<boolean> {
  return verifyStaffToken(req.cookies.get(STAFF_COOKIE)?.value)
}
