pipeline {
    agent any

    // Concurrency (one at a time), the quiet period, the build retention and the push trigger with its
    // path restriction are job properties set by Job DSL in casc.yml.j2. Declaring any of them here
    // would make Declarative rewrite them.
    options {
        timeout(time: 45, unit: 'MINUTES')
    }

    stages {
        stage('Apply Jenkins configuration') {
            steps {
                withCredentials([string(credentialsId: 'ansible-vault-pass', variable: 'VAULT_PASS')]) {
                    sh 'bash infra/jenkins/jenkins-config.sh'
                }
            }
        }
    }
}
