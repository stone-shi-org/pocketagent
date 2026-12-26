# ProGuard / R8 rules for PocketAgent Android (:app).
# Keep kotlinx.serialization generated serializers in :core.
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class com.shifamily.pocketagent.core.** {
    *** Companion;
}
-keepclasseswithmembers class com.shifamily.pocketagent.core.** {
    kotlinx.serialization.KSerializer serializer(...);
}
