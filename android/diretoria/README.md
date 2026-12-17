# TRIBUTO Diretoria para Android

O aplicativo abre a rota HTTPS da Diretoria por meio do Android Browser Helper. Requer Android 7 ou superior e um navegador compatível com Trusted Web Activity.

## Compilação

Use Java 17, Gradle 8.13, Android SDK 36 e build-tools 36.0.0. Execute `gradle -p android/diretoria :app:assembleRelease` para gerar o APK sem assinatura.

## Assinatura e distribuição

Assine o APK com a chave de distribuição da Diretoria antes de copiar o arquivo para `web/diretoria-app.apk`. O script `sign-apk.ps1` recebe os caminhos da ferramenta Android `apksigner.jar`, do keystore, do arquivo local de senha, do APK sem assinatura e da saída. O keystore usa o alias `diretoria`.

Mantenha o keystore e a senha em armazenamento seguro, fora do repositório. A mesma chave deve ser preservada para atualizações. A impressão SHA-256 do certificado precisa corresponder a `web/.well-known/assetlinks.json`. Nunca publique a chave ou a senha.
