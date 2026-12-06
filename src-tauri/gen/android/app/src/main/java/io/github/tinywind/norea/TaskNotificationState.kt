package io.github.tinywind.norea

import java.util.UUID

internal enum class TaskNotificationGroup(
  val key: String,
  val notificationId: Int,
  val pausable: Boolean = true,
) {
  DOWNLOADS("downloads", 1101),
  LIBRARY_METADATA("libraryMetadata", 1102),
  LIBRARY_UPDATES("libraryUpdates", 1103),
  SEARCH("search", 1104),
  CONTENT_SYNC("contentSync", 1105, pausable = false),
  APP_UPDATE("appUpdate", 1106, pausable = false);

  companion object {
    fun fromKey(key: String): TaskNotificationGroup? = entries.find { it.key == key }
  }
}

internal const val TASK_QUIET_NOTIFICATION_ID = 1001

internal data class TaskNotificationIdentity(val id: Int, val tag: String)

internal fun taskSourceNotificationIdentity(sourceId: String) =
  TaskNotificationIdentity(id = 1201, tag = "source/$sourceId")

internal fun taskCompletionNotificationIdentity(groupKey: String) =
  TaskNotificationIdentity(id = 1202, tag = "result/$groupKey")

internal const val TASK_VPN_RANGE_NOTIFICATION_ID = 1203

internal fun taskVpnDownloadNotificationIdentity(planId: String, rangeId: String) =
  TaskNotificationIdentity(TASK_VPN_RANGE_NOTIFICATION_ID, "vpn/${planId.length}:$planId/${rangeId.length}:$rangeId")

internal fun taskRemovedVpnDownloadNotificationIdentities(previousTags: Set<String>, currentTags: Set<String>) =
  (previousTags - currentTags).map { TaskNotificationIdentity(TASK_VPN_RANGE_NOTIFICATION_ID, it) }

internal data class TaskNotificationRuntimePlan(
  val anchorId: Int?,
  val quietAnchor: Boolean,
  val holdWakeLock: Boolean,
  val syncQuietAnchor: Boolean = false,
)

internal fun taskNotificationRuntimePlan(
  executionActive: Boolean,
  working: Boolean,
  groups: List<TaskNotificationGroup>,
  syncQuietAnchor: Boolean = false,
): TaskNotificationRuntimePlan {
  if (!executionActive) return TaskNotificationRuntimePlan(null, false, false, false)
  val group = groups.minByOrNull { it.notificationId }
  val quietAnchor = group == null
  return TaskNotificationRuntimePlan(
    anchorId = group?.notificationId ?: TASK_QUIET_NOTIFICATION_ID,
    quietAnchor = quietAnchor,
    holdWakeLock = working,
    syncQuietAnchor = quietAnchor && syncQuietAnchor,
  )
}

internal enum class BackgroundUploadAnchorAction {
  PASS_THROUGH,
  KEEP_EXISTING_NOOP,
  HOLD_SYNC_ANCHOR,
}

internal data class BackgroundUploadAnchorDecision(
  val action: BackgroundUploadAnchorAction,
  val armTimeout: Boolean,
)

internal fun decideBackgroundUploadAnchor(
  executionActive: Boolean,
  hasTransientNotices: Boolean,
  preemptiveAnchorActive: Boolean,
  isForegroundServiceActive: Boolean,
  pendingBackgroundUpload: Boolean,
  activityActive: Boolean,
  executionSuspended: Boolean = false,
  networkConnected: Boolean = true,
): BackgroundUploadAnchorDecision {
  val preservePreemptiveAnchor =
    !executionActive &&
      (preemptiveAnchorActive || isForegroundServiceActive) &&
      pendingBackgroundUpload &&
      !activityActive &&
      !executionSuspended &&
      networkConnected
  if (!preservePreemptiveAnchor) {
    return BackgroundUploadAnchorDecision(
      action = BackgroundUploadAnchorAction.PASS_THROUGH,
      armTimeout = false,
    )
  }
  if (preemptiveAnchorActive && !hasTransientNotices) {
    return BackgroundUploadAnchorDecision(
      action = BackgroundUploadAnchorAction.KEEP_EXISTING_NOOP,
      armTimeout = false,
    )
  }
  return BackgroundUploadAnchorDecision(
    action = BackgroundUploadAnchorAction.HOLD_SYNC_ANCHOR,
    armTimeout = !preemptiveAnchorActive,
  )
}

internal data class TaskNotificationProgress(val current: Int, val total: Int)

internal fun taskNotificationProgress(current: Int, total: Int?): TaskNotificationProgress? {
  if (total == null || total <= 0 || current < 0) return null
  return TaskNotificationProgress(current.coerceAtMost(total), total)
}

internal enum class TaskNotificationActionTarget { ACTIVITY, CONTROL }

private const val TASK_NOTIFICATION_MAX_SAFE_INTEGER = 9_007_199_254_740_991L

internal fun taskNotificationIdentifier(value: Any?, maxLength: Int = 512): String? =
  (value as? String)?.takeIf { id ->
    id.any { !it.isWhitespace() && it != '\uFEFF' } && id.length <= maxLength && id.none { it.code < 32 || it.code == 127 }
  }

private fun taskNotificationInteger(value: Any?, minimum: Long): Long? {
  val number = value as? Number ?: return null
  val integer = number.toLong()
  return integer.takeIf {
    it in minimum..TASK_NOTIFICATION_MAX_SAFE_INTEGER && number.toDouble().isFinite() && number.toDouble() == it.toDouble()
  }
}

internal data class TaskNotificationAction(
  val type: String,
  val groupKey: String? = null,
  val sourceId: String? = null,
  val scopeKey: String? = null,
  val revision: Long? = null,
  val planId: String? = null,
  val rangeId: String? = null,
  val profileId: String? = null,
  val generation: Long? = null,
  val checkpoint: Long? = null,
  val novelId: Long? = null,
  val chapterId: Long? = null,
) {
  fun accepts(target: TaskNotificationActionTarget): Boolean = when (type) {
    "openTasks", "openAttention", "openUpdates", "openBackupSettings", "openDeveloperSettings", "installDevUpdate" ->
      target == TaskNotificationActionTarget.ACTIVITY
    "openNovel" -> target == TaskNotificationActionTarget.ACTIVITY &&
      novelId != null && novelId in 1..TASK_NOTIFICATION_MAX_SAFE_INTEGER
    "openChapter" -> target == TaskNotificationActionTarget.ACTIVITY &&
      novelId != null && novelId in 1..TASK_NOTIFICATION_MAX_SAFE_INTEGER &&
      chapterId != null && chapterId in 1..TASK_NOTIFICATION_MAX_SAFE_INTEGER
    "pause", "resume" -> target == TaskNotificationActionTarget.CONTROL &&
      TaskNotificationGroup.fromKey(groupKey ?: "")?.pausable == true
    "verifySource" -> target == TaskNotificationActionTarget.ACTIVITY &&
      taskNotificationIdentifier(sourceId) != null && taskNotificationIdentifier(scopeKey, 2048) != null &&
      revision != null && revision in 1..TASK_NOTIFICATION_MAX_SAFE_INTEGER
    "verifyVpnDownload" -> target == TaskNotificationActionTarget.ACTIVITY &&
      taskNotificationIdentifier(planId, 128) != null && taskNotificationIdentifier(sourceId) != null &&
      taskNotificationIdentifier(rangeId, 128) != null && taskNotificationIdentifier(profileId, 128) != null &&
      generation != null && generation in 1..TASK_NOTIFICATION_MAX_SAFE_INTEGER &&
      checkpoint != null && checkpoint in 0..TASK_NOTIFICATION_MAX_SAFE_INTEGER
    else -> false
  }

  companion object {
    fun openTasks() = TaskNotificationAction(type = "openTasks")
    fun openAttention() = TaskNotificationAction(type = "openAttention")
    fun openUpdates() = TaskNotificationAction(type = "openUpdates")
    fun openBackupSettings() = TaskNotificationAction(type = "openBackupSettings")
    fun openDeveloperSettings() = TaskNotificationAction(type = "openDeveloperSettings")
    fun installDevUpdate() = TaskNotificationAction(type = "installDevUpdate")
    fun openNovel(novelId: Long) = TaskNotificationAction("openNovel", novelId = novelId)
    fun openChapter(novelId: Long, chapterId: Long) =
      TaskNotificationAction("openChapter", novelId = novelId, chapterId = chapterId)
    fun pause(groupKey: String) = TaskNotificationAction(type = "pause", groupKey = groupKey)
    fun resume(groupKey: String) = TaskNotificationAction(type = "resume", groupKey = groupKey)
    fun verifySource(sourceId: String, scopeKey: String, revision: Long) =
      TaskNotificationAction("verifySource", sourceId = sourceId, scopeKey = scopeKey, revision = revision)
    fun verifyVpnDownload(planId: String, sourceId: String, rangeId: String, profileId: String, generation: Long, checkpoint: Long) =
      TaskNotificationAction("verifyVpnDownload", planId = planId, sourceId = sourceId, rangeId = rangeId,
        profileId = profileId, generation = generation, checkpoint = checkpoint)
  }
}

internal fun defaultGroupOpenAction(group: TaskNotificationGroup): TaskNotificationAction =
  if (group == TaskNotificationGroup.CONTENT_SYNC) TaskNotificationAction.openBackupSettings()
  else TaskNotificationAction.openTasks()

internal fun taskNotificationActionFromFields(field: (String) -> Any?): TaskNotificationAction? {
  val action = when (field("type")) {
    "openTasks" -> TaskNotificationAction.openTasks()
    "openAttention" -> TaskNotificationAction.openAttention()
    "openUpdates" -> TaskNotificationAction.openUpdates()
    "openBackupSettings" -> TaskNotificationAction.openBackupSettings()
    "openDeveloperSettings" -> TaskNotificationAction.openDeveloperSettings()
    "installDevUpdate" -> TaskNotificationAction.installDevUpdate()
    "openNovel" -> TaskNotificationAction.openNovel(taskNotificationInteger(field("novelId"), 1) ?: return null)
    "openChapter" -> TaskNotificationAction.openChapter(
      taskNotificationInteger(field("novelId"), 1) ?: return null,
      taskNotificationInteger(field("chapterId"), 1) ?: return null,
    )
    "pause" -> TaskNotificationAction.pause(field("groupKey") as? String ?: return null)
    "resume" -> TaskNotificationAction.resume(field("groupKey") as? String ?: return null)
    "verifySource" -> TaskNotificationAction.verifySource(
      field("sourceId") as? String ?: return null,
      field("scopeKey") as? String ?: return null,
      taskNotificationInteger(field("revision"), 1) ?: return null,
    )
    "verifyVpnDownload" -> TaskNotificationAction.verifyVpnDownload(
      field("planId") as? String ?: return null,
      field("sourceId") as? String ?: return null,
      field("rangeId") as? String ?: return null,
      field("profileId") as? String ?: return null,
      taskNotificationInteger(field("generation"), 1) ?: return null,
      taskNotificationInteger(field("checkpoint"), 0) ?: return null,
    )
    else -> return null
  }
  return action.takeIf { it.accepts(TaskNotificationActionTarget.ACTIVITY) || it.accepts(TaskNotificationActionTarget.CONTROL) }
}

internal fun TaskNotificationAction.toFields(): Map<String, Any> = buildMap {
  put("type", type)
  groupKey?.let { put("groupKey", it) }
  sourceId?.let { put("sourceId", it) }
  scopeKey?.let { put("scopeKey", it) }
  revision?.let { put("revision", it) }
  planId?.let { put("planId", it) }
  rangeId?.let { put("rangeId", it) }
  profileId?.let { put("profileId", it) }
  generation?.let { put("generation", it) }
  checkpoint?.let { put("checkpoint", it) }
  novelId?.let { put("novelId", it) }
  chapterId?.let { put("chapterId", it) }
}

internal data class TaskNotificationActionToken(
  val identity: String,
  val token: String,
  val action: TaskNotificationAction,
)

internal data class TaskNotificationActionState(
  val tokens: List<TaskNotificationActionToken> = emptyList(),
  val pending: List<TaskNotificationAction> = emptyList(),
)

internal class TaskNotificationActionRegistry(
  initial: TaskNotificationActionState = TaskNotificationActionState(),
  private val tokenFactory: () -> String = { UUID.randomUUID().toString() },
  private val persist: (TaskNotificationActionState) -> Unit = {},
) {
  private var state = initial

  @Synchronized
  fun token(identity: String, action: TaskNotificationAction): String {
    val current = state.tokens.find { it.identity == identity }
    if (current?.action == action) return current.token
    val record = TaskNotificationActionToken(identity, tokenFactory(), action)
    save(state.copy(tokens = state.tokens.filterNot { it.identity == identity } + record))
    return record.token
  }

  @Synchronized
  fun retainIdentities(identities: Set<String>) {
    val retained = state.tokens.filter { it.identity in identities }
    if (retained.size != state.tokens.size) save(state.copy(tokens = retained))
  }

  @Synchronized
  fun removeGroupActions() {
    val retained = state.tokens.filterNot { it.identity.startsWith("group/") }
    if (retained.size != state.tokens.size) save(state.copy(tokens = retained))
  }

  @Synchronized
  fun enqueue(token: String, target: TaskNotificationActionTarget): TaskNotificationActionToken? {
    val current = state.tokens.find { it.token == token } ?: return null
    if (!current.action.accepts(target)) return null
    val renewed = current.copy(token = tokenFactory())
    save(state.copy(
      tokens = state.tokens.map { if (it.identity == current.identity) renewed else it },
      pending = state.pending + current.action,
    ))
    return renewed
  }

  @Synchronized
  fun drain(): List<TaskNotificationAction> {
    val pending = state.pending
    if (pending.isNotEmpty()) save(state.copy(pending = emptyList()))
    return pending
  }

  private fun save(next: TaskNotificationActionState) {
    persist(next)
    state = next
  }
}
