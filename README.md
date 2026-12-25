# Такси 24/7 Нытва

Android MVP scaffold with separate passenger and driver APK flavors.

## Build
Run `gradle assemblePassengerDebug assembleDriverDebug` with JDK 17 and Gradle 8.9. GitHub Actions builds both APKs and uploads them as an artifact.

## Important
This is an early UI prototype only. Orders are not sent to a server; driver dispatch, authentication, persistent storage, real-time chat, payment confirmation, admin tools, GPS and production security are not implemented. Do not use for real rides or payments.
