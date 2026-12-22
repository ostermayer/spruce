  // Spruce alias switch. Keep the previous explicit state for rollback,
  // including DEFAULT for aliases relying on the manifest.
  private data class Alias(val component: ComponentName, val previous: Int) {
    val name = component.className.substringAfterLast('.')
    val enabled = previous == PackageManager.COMPONENT_ENABLED_STATE_ENABLED ||
      (previous == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT && name == DEFAULT_ALIAS_NAME)
  }

  private fun aliases(pm: PackageManager, pkg: String): List<Alias> {
    val info = pm.getPackageInfo(pkg, PackageManager.GET_ACTIVITIES or PackageManager.GET_DISABLED_COMPONENTS)
    return info.activities.orEmpty().filter {
      it.targetActivity == "$pkg.$MAIN_ACTIVITY_NAME" && it.name.startsWith("$pkg.$MAIN_ACTIVITY_NAME")
    }.map {
      val component = ComponentName(pkg, it.name)
      Alias(component, pm.getComponentEnabledSetting(component))
    }
  }

  private fun getAppIconName(): String? {
    val context = checkNotNull(appContext.reactContext)
    val active = aliases(context.packageManager, context.packageName).single { it.enabled }.name
    return if (active == DEFAULT_ALIAS_NAME) null else active.removePrefix(MAIN_ACTIVITY_NAME)
  }

  private suspend fun setAlternateAppIcon(icon: String?): String? = withContext(Dispatchers.Main) {
    val context = checkNotNull(appContext.reactContext)
    val pm = context.packageManager
    val all = aliases(pm, context.packageName)
    val target = if (icon == null || icon == "Default") DEFAULT_ALIAS_NAME else "$MAIN_ACTIVITY_NAME$icon"
    require(all.any { it.name == target }) { "Unknown app icon alias" }
    val changes = all.filter { it.enabled != (it.name == target) }
    val flags = PackageManager.DONT_KILL_APP
    fun desired(alias: Alias) = if (alias.name == target) PackageManager.COMPONENT_ENABLED_STATE_ENABLED
      else PackageManager.COMPONENT_ENABLED_STATE_DISABLED

    if (changes.isNotEmpty() && android.os.Build.VERSION.SDK_INT >= 33) {
      pm.setComponentEnabledSettings(changes.map {
        PackageManager.ComponentEnabledSetting(it.component, desired(it), flags)
      })
    } else {
      // Old Android lacks a transaction. Enable first. If rollback cannot
      // restore an old launcher, leave the target enabled rather than hide the app.
      val applied = mutableListOf<Alias>()
      try {
        for (alias in changes.sortedBy { if (it.name == target) 0 else 1 }) {
          pm.setComponentEnabledSetting(alias.component, desired(alias), flags)
          applied.add(alias)
        }
      } catch (failure: Exception) {
        for (alias in applied.asReversed()) {
          try {
            pm.setComponentEnabledSetting(alias.component, alias.previous, flags)
          } catch (rollback: Exception) {
            failure.addSuppressed(rollback)
            break
          }
        }
        throw failure
      }
    }
    if (target == DEFAULT_ALIAS_NAME) null else icon
  }
}
