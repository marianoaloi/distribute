# Remotly Dupication Resolver
## Description 
I run the CLI of this project in a server folder to classify and test the media I have there. The result is a big conjunct of medias that is similar. I want get the media remotly by the user@server:path_with_report_duplication (something like maloi@192.168.1.21:/opt/huge/maloi/tmp/reports/lsr-20261123-083833.json) the feature by the report get "For algorithm" the remotly files and in the folder I choice move the original files , the thumbnails (if there is) and database information. The Idea is move part of the big group to my actual enviroment and here analises . The file never return to server , I process in the server to approvated the machine .

# Structure tecnical
I want a new menu "Remote" with a submenu "Get Files by Algorithm". When click a complete screen is opened and In a select field I need choice the "algorithm duplicate" I will start to move and analise. and the other 3 informaions username , server(IP or DNS) and report file in the remote SSH enviroment (the user need put the complete absolut file path).

The structure of file and folder there are in the remote server from the root of the folder analise need to be replicated in the folder i choice (normaly the folder is empty , but if there are problems in process the feature can overwrite the file)

When click in send the system start to analise the work and give the feedback of the moving process. only return to the normal vision when finish the moving process.

The idea is make the same work I do now with the choiced remotly files by algorithm. at end the folder can work in duplicate and normal folder moving. 

**can use [ ssh2 npm library (SFTP) ]**