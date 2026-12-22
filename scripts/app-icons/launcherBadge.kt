  // Spruce launcher badges. The library's static dispatcher caches the
  // notification entry point (MAIN/INFO). Give its public Badger implementations
  // the current MAIN/LAUNCHER alias on every update, including a clear.
  private fun applyLauncherBadge(context: Context, badgeCount: Int) {
    val pm = context.packageManager
    val launch = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(context.packageName)
    val alias = pm.queryIntentActivities(launch, 0).single().activityInfo
    val component = ComponentName(alias.packageName, alias.name)
    val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
    val launcher = pm.resolveActivity(home, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
    val implementations = listOf<Badger>(
      AdwHomeBadger(), ApexHomeBadger(), DefaultBadger(), NewHtcHomeBadger(),
      NovaHomeBadger(), SonyHomeBadger(), AsusHomeBadger(), HuaweiHomeBadger(),
      OPPOHomeBader(), SamsungHomeBadger(), ZukHomeBadger(), VivoHomeBadger(),
      ZTEHomeBadger(), EverythingMeHomeBadger()
    )
    val badger = implementations.firstOrNull { launcher in it.supportLaunchers } ?:
      when (android.os.Build.MANUFACTURER.uppercase(java.util.Locale.ROOT)) {
        "HUAWEI", "HONOR" -> HuaweiHomeBadger()
        "ZUK" -> ZukHomeBadger()
        "OPPO" -> OPPOHomeBader()
        "VIVO" -> VivoHomeBadger()
        "ZTE" -> ZTEHomeBadger()
        else -> DefaultBadger()
      }
    badger.executeBadge(context, component, badgeCount)
  }

  fun setBadgeCount(context: Context, badgeCount: Int): Boolean {
    return try {
      applyLauncherBadge(context.applicationContext, badgeCount)
      BadgeHelper.badgeCount = badgeCount
      true
    } catch (error: Exception) {
      Log.d("expo-notifications", "Launcher badge unavailable", error)
      false
    }
  }
}
