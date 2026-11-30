/**
 * Tính lại phần điểm dòng game từ game test đã duyệt cho mọi tester (chạy 1 lần khi deploy, chạy lại an toàn).
 *   npm run tester:test-bonus
 *   npm run tester:test-bonus -- --email someone@garena.vn     chỉ 1 tester, in breakdown
 */
import "../load-env";
import { prismaApp } from "../utils/prisma-app";
import { applyTestBonus, applyTestBonusAll } from "../services/tester-test-bonus";

async function main() {
  const i = process.argv.indexOf("--email");
  const email = i >= 0 ? process.argv[i + 1]?.trim().toLowerCase() : "";
  if (!email) {
    console.log(JSON.stringify(await applyTestBonusAll(), null, 2));
    return;
  }
  const user = await prismaApp.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) throw new Error(`Không tìm thấy user ${email}`);
  const changed = await applyTestBonus(user.id);
  const rows = await prismaApp.testerGenreScore.findMany({ where: { userId: user.id }, orderBy: { finalScore: "desc" } });
  console.log(`${email}: ${changed} dòng thay đổi`);
  for (const r of rows) {
    console.log(
      `${r.genre.padEnd(12)} ${String(r.finalScore).padStart(3)} = khảo sát ${r.surveyScore} (${r.source}) · test ${r.testCount}+${r.testSecondaryCount} game, ${r.testHours}h, +${r.testBonus}`,
    );
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prismaApp.$disconnect().catch(() => undefined);
  });
